//! Screenshot decoding for the mirror-serve `screenshot` command.
//!
//! The ring buffer stores the phone's encoded Annex-B access units, so a
//! screenshot needs a real decoder: a H.264/HEVC picture cannot be produced
//! from a single access unit, only from the GOP that precedes it. This module
//! drives the inbox Windows Media Foundation decoder MFT entirely in software
//! (no D3D11 device is created), decodes the buffered GOP, and encodes the
//! newest picture as a PNG. The `macOS` `VideoToolbox` counterpart is tracked in
//! the PRD as a later milestone.

/// Windows Media Foundation software decoding for the screenshot command.
#[cfg(windows)]
#[allow(unsafe_code)]
pub mod platform {
    use std::path::Path;
    use std::sync::OnceLock;

    use windows::Win32::Media::MediaFoundation::{
        CMSH264DecoderMFT, IMFActivate, IMFSample, IMFMediaType, IMFTransform, MFMediaType_Video,
        MFSTARTUP_FULL, MFStartup, MFVideoFormat_H264, MFVideoFormat_HEVC, MFVideoFormat_NV12,
        MFVideoInterlace_Progressive, MFT_CATEGORY_VIDEO_DECODER, MFT_ENUM_FLAG_HARDWARE,
        MFT_ENUM_FLAG_LOCALMFT, MFT_ENUM_FLAG_ASYNCMFT, MFT_ENUM_FLAG_SYNCMFT,
        MFT_ENUM_FLAG_SORTANDFILTER, MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
        MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM,
        MFT_REGISTER_TYPE_INFO, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample,
        MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_MT_COMPRESSED,
        MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
        MF_MT_SUBTYPE, MF_TRANSFORM_ASYNC, MF_TRANSFORM_ASYNC_UNLOCK, MFTEnumEx, MF_VERSION,
    };
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
        CoTaskMemFree,
    };
    use windows::core::HRESULT;

    /// Media Foundation COM errors, kept separate from the module's
    /// string-error API so `std::result::Result` stays unshadowed.
    type MfResult<T> = windows::core::Result<T>;

    use crate::mirror_serve::AuFrame;

    /// `MF_E_NOT_ACCEPTING`: the decoder wants its output drained first.
    /// (The `windows` crate does not export this HRESULT constant.)
    const MF_E_NOT_ACCEPTING: HRESULT = HRESULT(0xC00D_36B5_u32.cast_signed());

    /// One decoded picture in planar NV12, tightly packed (no stride padding).
    struct Nv12Frame {
        width: u32,
        height: u32,
        y: Vec<u8>,
        uv: Vec<u8>,
        stride_y: usize,
        stride_uv: usize,
    }

    /// Initialises COM + Media Foundation once per process. `MFStartup` is
    /// reference counted, and the process teardown frees the rest.
    fn mf_runtime() -> &'static () {
        static RUNTIME: OnceLock<()> = OnceLock::new();
        RUNTIME.get_or_init(|| {
            // SAFETY: COM/MF process-wide initialisation; this is the same
            // bootstrap every Media Foundation consumer performs and it is
            // idempotent (both calls are reference counted).
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                if MFStartup(MF_VERSION, MFSTARTUP_FULL).is_err() {
                    eprintln!("<- mirror screenshot: MFStartup failed; PNG output unavailable");
                }
            }
        })
    }

    /// Decodes the buffered GOP and writes the newest picture to `out` as PNG.
    ///
    /// `width`/`height` come from the stream metadata (the RTSP negotiation);
    /// the software H.264 MFT needs the frame size up front.
    pub fn decode_gop_to_png(
        frames: &[AuFrame],
        is_h264: bool,
        width: u32,
        height: u32,
        out: &Path,
    ) -> Result<(), String> {
        let Some(last) = frames.last() else {
            return Err("no video buffered yet (is the mirror session streaming?)".to_owned());
        };
        if width == 0 || height == 0 {
            return Err("stream size is not known yet; try again once streaming starts".to_owned());
        }
        mf_runtime();
        let mut decoder = MftDecoder::new(last.is_h264 || is_h264, width, height)
            .map_err(|error| format!("cannot create the screenshot decoder: {error}"))?;
        let mut newest: Option<Nv12Frame> = None;
        for frame in frames {
            // Synthetic monotonically increasing timestamps: the ring buffer
            // does not keep the 90 kHz PTS, and the inbox decoders only use
            // them for B-frame reordering, which the phone stream does not use.
            let time = i64::try_from(frame.seq)
                .map_err(|_| "frame sequence overflow".to_owned())?
                * 3_000;
            let pictures = decoder
                .decode(&frame.data, time)
                .map_err(|error| format!("the screenshot decoder failed: {error}"))?;
            for picture in pictures {
                newest = Some(picture);
            }
        }
        let frame = newest.ok_or_else(|| {
            "the decoder produced no picture; dump the GOP as .h264 and inspect it with ffplay"
                .to_owned()
        })?;
        write_png(&nv12_to_bgra(&frame), frame.width, frame.height, out)
    }

    /// Software wrapper around the inbox Media Foundation decoder MFT.
    struct MftDecoder {
        transform: IMFTransform,
        /// Whether the MFT allocates its own output samples.
        provides_samples: bool,
    }

    impl MftDecoder {
        /// Creates a system-memory decoder MFT for `codec` at the given size.
        fn new(is_h264: bool, width: u32, height: u32) -> MfResult<Self> {
            // SAFETY: Media Foundation COM calls only; the MFT is used from
            // this single thread after creation.
            unsafe {
                let transform = Self::instantiate(is_h264)?;
                // Microsoft and vendor decoders may advertise the asynchronous
                // model; unlocking it is mandatory before synchronous calls.
                if let Ok(attributes) = transform.GetAttributes()
                    && attributes
                        .GetUINT32(&MF_TRANSFORM_ASYNC)
                        .is_ok_and(|value| value != 0)
                {
                    attributes.SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)?;
                }
                let subtype = if is_h264 {
                    MFVideoFormat_H264
                } else {
                    MFVideoFormat_HEVC
                };
                let input = MFCreateMediaType()?;
                input.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
                input.SetGUID(&MF_MT_SUBTYPE, &raw const subtype)?;
                input.SetUINT64(
                    &MF_MT_FRAME_SIZE,
                    (u64::from(width) << 32) | u64::from(height),
                )?;
                input.SetUINT32(&MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive.0 as u32)?;
                input.SetUINT32(&MF_MT_COMPRESSED, 1)?;
                transform.SetInputType(0, &input, 0)?;
                Self::negotiate_output(&transform)?;
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)?;
                transform.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0)?;
                let info = transform.GetOutputStreamInfo(0)?;
                let provides_samples =
                    info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32 != 0;
                Ok(Self {
                    transform,
                    provides_samples,
                })
            }
        }

        /// Instantiates the inbox H.264 decoder or enumerates installed HEVC
        /// decoders (the inbox HEVC MFT may be an OEM "extension" that must be
        /// activated through `MFTEnumEx`).
        fn instantiate(is_h264: bool) -> MfResult<IMFTransform> {
            // SAFETY: COM activation of inbox MFTs; `MFTEnumEx` fills a raw
            // array that is released via `CoTaskMemFree` before returning.
            unsafe {
                if is_h264 {
                    return CoCreateInstance(&CMSH264DecoderMFT, None, CLSCTX_INPROC_SERVER);
                }
                let input = MFT_REGISTER_TYPE_INFO {
                    guidMajorType: MFMediaType_Video,
                    guidSubtype: MFVideoFormat_HEVC,
                };
                let flags = MFT_ENUM_FLAG_SYNCMFT
                    | MFT_ENUM_FLAG_ASYNCMFT
                    | MFT_ENUM_FLAG_LOCALMFT
                    | MFT_ENUM_FLAG_HARDWARE
                    | MFT_ENUM_FLAG_SORTANDFILTER;
                let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
                let mut count = 0_u32;
                MFTEnumEx(
                    MFT_CATEGORY_VIDEO_DECODER,
                    flags,
                    Some(&raw const input),
                    None,
                    &raw mut activates,
                    &raw mut count,
                )?;
                let mut last_err = windows::core::Error::from(HRESULT(0xC00D_36B8_u32.cast_signed()));
                let mut created: Option<IMFTransform> = None;
                if !activates.is_null() && count > 0 {
                    let slice = std::slice::from_raw_parts_mut(activates, count as usize);
                    for slot in slice {
                        if let Some(activate) = slot.take()
                            && created.is_none()
                        {
                            match activate.ActivateObject::<IMFTransform>() {
                                Ok(mft) => created = Some(mft),
                                Err(err) => last_err = err,
                            }
                        }
                    }
                    CoTaskMemFree(Some(activates.cast()));
                }
                created.ok_or(last_err)
            }
        }

        /// Picks the decoder's NV12 output type (the first one offered).
        fn negotiate_output(transform: &IMFTransform) -> MfResult<IMFMediaType> {
            unsafe {
                for index in 0..64_u32 {
                    let candidate = transform.GetOutputAvailableType(0, index)?;
                    if candidate.GetGUID(&MF_MT_SUBTYPE)? == MFVideoFormat_NV12 {
                        transform.SetOutputType(0, &candidate, 0)?;
                        return Ok(candidate);
                    }
                }
                Err(windows::core::Error::from(HRESULT(
                    0xC00D_36C4_u32.cast_signed(),
                )))
            }
        }

        /// Decodes one access unit; returns every completed picture.
        fn decode(&mut self, annex_b: &[u8], time_100ns: i64) -> MfResult<Vec<Nv12Frame>> {
            // SAFETY: MFT input plumbing; the copied payload is owned by the
            // media buffer created above and the sample is consumed by
            // `ProcessInput` before it goes out of scope.
            unsafe {
                let sample = MFCreateSample()?;
                let buffer =
                    MFCreateMemoryBuffer(u32::try_from(annex_b.len().max(1)).unwrap_or(u32::MAX))?;
                {
                    let mut target: *mut u8 = std::ptr::null_mut();
                    buffer.Lock(&raw mut target, None, None)?;
                    if !target.is_null() {
                        std::ptr::copy_nonoverlapping(annex_b.as_ptr(), target, annex_b.len());
                    }
                    buffer.Unlock()?;
                }
                buffer.SetCurrentLength(u32::try_from(annex_b.len()).unwrap_or(u32::MAX))?;
                sample.AddBuffer(&buffer)?;
                sample.SetSampleTime(time_100ns)?;
                match self.transform.ProcessInput(0, &sample, 0) {
                    Ok(()) => {}
                    Err(error) if error.code() == MF_E_NOT_ACCEPTING => {
                        let drained = self.drain()?;
                        self.transform.ProcessInput(0, &sample, 0)?;
                        return Ok(drained);
                    }
                    Err(error) => return Err(error),
                }
                self.drain()
            }
        }

        /// Collects finished pictures until the decoder wants more input.
        fn drain(&mut self) -> MfResult<Vec<Nv12Frame>> {
            // SAFETY: MFT output plumbing; `ManuallyDrop` mirrors the upstream
            // GUI decoder — the buffers array owns raw pointers that must be
            // taken out before they drop again.
            unsafe {
                let mut out = Vec::new();
                loop {
                    let sample = if self.provides_samples {
                        None
                    } else {
                        let info = self.transform.GetOutputStreamInfo(0)?;
                        let buffer = MFCreateMemoryBuffer(info.cbSize.max(1))?;
                        let sample = MFCreateSample()?;
                        sample.AddBuffer(&buffer)?;
                        Some(sample)
                    };
                    let mut buffers = [MFT_OUTPUT_DATA_BUFFER {
                        dwStreamID: 0,
                        pSample: std::mem::ManuallyDrop::new(sample),
                        dwStatus: 0,
                        pEvents: std::mem::ManuallyDrop::new(None),
                    }];
                    let mut status = 0_u32;
                    let result = self.transform.ProcessOutput(0, &mut buffers, &raw mut status);
                    let sample = std::mem::ManuallyDrop::take(&mut buffers[0].pSample);
                    std::mem::drop(std::mem::ManuallyDrop::take(&mut buffers[0].pEvents));
                    match result {
                        Ok(()) => {
                            if let Some(sample) = sample
                                && let Some(frame) = self.picture(&sample)?
                            {
                                out.push(frame);
                            }
                        }
                        Err(error) if error.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => {
                            return Ok(out);
                        }
                        Err(error) if error.code() == MF_E_TRANSFORM_STREAM_CHANGE => {
                            Self::negotiate_output(&self.transform)?;
                        }
                        Err(error) => return Err(error),
                    }
                }
            }
        }

        /// Copies one output sample into a tightly packed [`Nv12Frame`].
        ///
        /// # Safety
        ///
        /// `sample` must be a valid output sample produced by `ProcessOutput`
        /// on this transform; `buffer.Lock` hands out a raw pointer that stays
        /// valid until `Unlock`, and the slice borrow below remains inside
        /// that window.
        unsafe fn picture(&self, sample: &IMFSample) -> MfResult<Option<Nv12Frame>> {
            // SAFETY: `buffer.Lock` hands out a raw pointer valid until
            // `Unlock`; the slice borrow stays inside that window.
            unsafe {
                let Ok(buffer) = sample.ConvertToContiguousBuffer() else {
                    return Ok(None);
                };
                let output = self.transform.GetOutputCurrentType(0)?;
                let size = output.GetUINT64(&MF_MT_FRAME_SIZE)?;
                let width = (size >> 32) as u32;
                let height = (size & 0xFFFF_FFFF) as u32;
                let stride = output
                    .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                    .map_or(width.cast_signed(), u32::cast_signed);
                let stride_y = stride.unsigned_abs() as usize;
                let stride_uv = stride_y;
                let mut source: *mut u8 = std::ptr::null_mut();
                let mut length = 0_u32;
                buffer.Lock(&raw mut source, None, Some(&raw mut length))?;
                let width_px = width as usize;
                let height_px = height as usize;
                let mut frame = Nv12Frame {
                    width,
                    height,
                    y: vec![0_u8; width_px * height_px],
                    uv: vec![0_u8; width_px * (height_px / 2)],
                    stride_y: width_px,
                    stride_uv: width_px,
                };
                if !source.is_null()
                    && length as usize >= stride_y * height_px + stride_uv * (height_px / 2)
                {
                    let bytes = std::slice::from_raw_parts(source, length as usize);
                    let bottom_up = stride < 0;
                    for row in 0..height_px {
                        let source_row = if bottom_up { height_px - 1 - row } else { row };
                        let y_src = source_row * stride_y;
                        frame.y[row * width_px..(row + 1) * width_px]
                            .copy_from_slice(&bytes[y_src..y_src + width_px]);
                        if row % 2 == 0 {
                            let uv_src = stride_y * height_px + (source_row / 2) * stride_uv;
                            let uv_dst = (row / 2) * width_px;
                            frame.uv[uv_dst..uv_dst + width_px]
                                .copy_from_slice(&bytes[uv_src..uv_src + width_px]);
                        }
                    }
                }
                buffer.Unlock()?;
                Ok(Some(frame))
            }
        }
    }

    /// BT.709 limited-range NV12 → BGRA (top-down), `4 * width * height` bytes.
    ///
    /// Fixed-point coefficients `× 1024` with `+512` rounding; phone capture
    /// streams are BT.709 limited range in practice (HDR/BT.2020 tint is a
    /// known first-milestone limitation).
    fn nv12_to_bgra(frame: &Nv12Frame) -> Vec<u8> {
        const Y_OFFSET: i32 = 16;
        const Y_SCALE: i32 = 1192;
        const R_V: i32 = 1836;
        const G_U: i32 = -218;
        const G_V: i32 = -546;
        const B_U: i32 = 2163;
        let width_px = frame.width as usize;
        let height_px = frame.height as usize;
        let mut out = vec![0_u8; width_px * height_px * 4];
        for row in 0..height_px {
            let y_row = &frame.y[row * frame.stride_y..row * frame.stride_y + width_px];
            let uv_row =
                &frame.uv[(row / 2) * frame.stride_uv..(row / 2) * frame.stride_uv + width_px];
            let out_row = &mut out[row * width_px * 4..(row + 1) * width_px * 4];
            let mut col = 0_usize;
            // Two neighbouring luma pixels share one (U, V) pair: compute its
            // three colour contributions once instead of per pixel.
            while col + 1 < width_px {
                let u_offset = i32::from(uv_row[col]) - 128;
                let v_offset = i32::from(uv_row[col + 1]) - 128;
                let cr = R_V * v_offset + 512;
                let cg = G_U * u_offset + G_V * v_offset + 512;
                let cb = B_U * u_offset + 512;
                for dx in 0..2 {
                    let yy = (i32::from(y_row[col + dx]) - Y_OFFSET) * Y_SCALE;
                    let pixel = (col + dx) * 4;
                    out_row[pixel] = clamp_u8((yy + cb) >> 10);
                    out_row[pixel + 1] = clamp_u8((yy + cg) >> 10);
                    out_row[pixel + 2] = clamp_u8((yy + cr) >> 10);
                    out_row[pixel + 3] = 255;
                }
                col += 2;
            }
            if col < width_px {
                // Degenerate odd-width frame: reuse the last complete UV pair.
                let base = (col & !1).min(width_px - 2);
                let u_offset = i32::from(uv_row[base]) - 128;
                let v_offset = i32::from(uv_row[base + 1]) - 128;
                let yy = (i32::from(y_row[col]) - Y_OFFSET) * Y_SCALE;
                let pixel = col * 4;
                out_row[pixel] = clamp_u8((yy + B_U * u_offset + 512) >> 10);
                out_row[pixel + 1] = clamp_u8((yy + G_U * u_offset + G_V * v_offset + 512) >> 10);
                out_row[pixel + 2] = clamp_u8((yy + R_V * v_offset + 512) >> 10);
                out_row[pixel + 3] = 255;
            }
        }
        out
    }

    fn clamp_u8(value: i32) -> u8 {
        u8::try_from(value.clamp(0, 255)).unwrap_or(0)
    }

    /// Encodes tightly packed BGRA bytes as PNG (the `image` crate expects
    /// RGBA channel order, so red and blue swap in place).
    fn write_png(bgra: &[u8], width: u32, height: u32, out: &Path) -> Result<(), String> {
        let mut rgba = bgra.to_vec();
        for pixel in rgba.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        image::save_buffer(out, &rgba, width, height, image::ColorType::Rgba8)
            .map_err(|error| format!("cannot write {}: {error}", out.display()))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn grey_nv12(width: u32, height: u32, y: u8) -> Nv12Frame {
            Nv12Frame {
                width,
                height,
                y: vec![y; width as usize * height as usize],
                uv: vec![128; width as usize * (height as usize / 2)],
                stride_y: width as usize,
                stride_uv: width as usize,
            }
        }

        #[test]
        fn grey_nv12_converts_to_a_grey_opaque_bgra_frame() {
            let frame = grey_nv12(7, 4, 100);
            let bgra = nv12_to_bgra(&frame);
            assert_eq!(bgra.len(), 7 * 4 * 4);
            for pixel in bgra.as_chunks::<4>().0 {
                // Neutral chroma keeps R = G = B; BT.709 limited maps
                // luma 100 to roughly the same grey in every channel.
                let [blue, green, red, alpha] = pixel;
                assert_eq!(*alpha, 255);
                assert_eq!(red, green);
                assert_eq!(green, blue);
                assert!(
                    (i32::from(*red) - 97).abs() <= 2,
                    "luma 100 → grey ~97, got {red}"
                );
            }
        }
    }
}

#[cfg(not(windows))]
/// Windows-only screenshot decoding; other platforms report the gap.
pub mod platform {
    use std::path::Path;

    use crate::mirror_serve::AuFrame;

    /// Screenshots need a decoder for the phone's H.264/HEVC stream; the
    /// Windows Media Foundation implementation is the only one so far.
    pub fn decode_gop_to_png(
        _frames: &[AuFrame],
        _is_h264: bool,
        _width: u32,
        _height: u32,
        _out: &Path,
    ) -> Result<(), String> {
        Err("PNG screenshots are Windows-only for now; dump the GOP as .h264 instead".to_owned())
    }
}
