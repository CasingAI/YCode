//! Screenshot decoding for the mirror-serve `screenshot` command.
//!
//! The ring buffer stores the phone's encoded Annex-B access units, so a
//! screenshot needs a real decoder: a H.264/HEVC picture cannot be produced
//! from a single access unit, only from the GOP that precedes it. This module
//! drives the inbox Windows Media Foundation decoder MFT entirely in software
//! (no D3D11 device is created), decodes the buffered GOP, and encodes the
//! newest picture as a PNG. The `macOS` `VideoToolbox` counterpart is tracked in
//! the PRD as a later milestone.

/// macOS-style arrow pointer shape, normalized to the cursor box.
/// Hotspot (arrow tip) is `(0, 0)`.
const POINTER_POLYGON: &[(f32, f32)] = &[
    (0.00, 0.00),
    (0.00, 0.80),
    (0.20, 0.62),
    (0.34, 0.94),
    (0.47, 0.88),
    (0.34, 0.56),
    (0.56, 0.56),
];

/// Cursor size for a screen height: about 1/12 of the screen height.
#[must_use]
pub fn pointer_size_for(height: u32) -> u32 {
    (height / 12).max(8)
}

/// Draws the pointer arrow at `(x, y)` (hotspot = arrow tip) on a tightly
/// packed BGRA buffer: black fill with a white outline. Pure scanline
/// rasterization, no extra dependencies.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss
)]
pub fn draw_pointer_bgra(bgra: &mut [u8], width: u32, height: u32, x: u32, y: u32, size: u32) {
    if width == 0 || height == 0 || size == 0 || x >= width || y >= height {
        return;
    }
    let w = width as usize;
    let h = height as usize;
    if bgra.len() < w * h * 4 {
        return;
    }
    let size_f = size as f32;
    let outline = i32::try_from((size / 12).clamp(1, 3)).unwrap_or(1);
    let origin_x = i32::try_from(x).unwrap_or(0);
    let origin_y = i32::try_from(y).unwrap_or(0);
    let points: Vec<(i32, i32)> = POINTER_POLYGON
        .iter()
        .map(|&(nx, ny)| {
            (
                origin_x + (nx * size_f).round() as i32,
                origin_y + (ny * size_f).round() as i32,
            )
        })
        .collect();
    let min_x = points.iter().map(|p| p.0).min().unwrap_or(0) - outline;
    let max_x = points.iter().map(|p| p.0).max().unwrap_or(0) + outline;
    let min_y = points.iter().map(|p| p.1).min().unwrap_or(0) - outline;
    let max_y = points.iter().map(|p| p.1).max().unwrap_or(0) + outline;
    let x0 = min_x.max(0);
    let y0 = min_y.max(0);
    let x1 = max_x.min(i32::try_from(width).unwrap_or(i32::MAX) - 1);
    let y1 = max_y.min(i32::try_from(height).unwrap_or(i32::MAX) - 1);
    if x0 > x1 || y0 > y1 {
        return;
    }
    let bw = (x1 - x0 + 1) as usize;
    let bh = (y1 - y0 + 1) as usize;
    let mut fill = vec![false; bw * bh];
    let edge_count = points.len();
    for row in 0..bh {
        let sy = (y0 + row as i32) as f32 + 0.5;
        let mut crossings: Vec<f32> = Vec::with_capacity(edge_count);
        for index in 0..edge_count {
            let (ax, ay) = points[index];
            let (bx, by) = points[(index + 1) % edge_count];
            let (ax, ay, bx, by) = (ax as f32, ay as f32, bx as f32, by as f32);
            if (ay <= sy && by > sy) || (by <= sy && ay > sy) {
                let t = (sy - ay) / (by - ay);
                crossings.push(ax + t * (bx - ax));
            }
        }
        crossings.sort_by(f32::total_cmp);
        for pair in crossings.chunks_exact(2) {
            let start = (pair[0] - 0.5).ceil() as i32;
            let end = (pair[1] - 0.5).ceil() as i32 - 1;
            for px in start..=end {
                if px >= x0 && px <= x1 {
                    fill[row * bw + (px - x0) as usize] = true;
                }
            }
        }
    }
    let mut white = vec![false; bw * bh];
    for row in 0..bh {
        for col in 0..bw {
            if fill[row * bw + col] {
                continue;
            }
            let mut near = false;
            'search: for dr in -outline..=outline {
                let rr = row as i32 + dr;
                if rr < 0 || rr >= bh as i32 {
                    continue;
                }
                for dc in -outline..=outline {
                    let cc = col as i32 + dc;
                    if cc < 0 || cc >= bw as i32 {
                        continue;
                    }
                    if fill[rr as usize * bw + cc as usize] {
                        near = true;
                        break 'search;
                    }
                }
            }
            if near {
                white[row * bw + col] = true;
            }
        }
    }
    for row in 0..bh {
        for col in 0..bw {
            let color = if fill[row * bw + col] {
                [0_u8, 0, 0, 255]
            } else if white[row * bw + col] {
                [255_u8, 255, 255, 255]
            } else {
                continue;
            };
            let px = x0 + col as i32;
            let py = y0 + row as i32;
            let offset = (py as usize * w + px as usize) * 4;
            bgra[offset..offset + 4].copy_from_slice(&color);
        }
    }
}

/// Encodes tightly packed RGBA bytes as PNG on every platform.
pub fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    use image::ImageEncoder as _;
    let expected = usize::try_from(width)
        .ok()
        .and_then(|w| usize::try_from(height).ok().and_then(|h| w.checked_mul(h)))
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "invalid image dimensions".to_owned())?;
    if rgba.len() != expected {
        return Err(format!(
            "RGBA buffer size {} does not match {width}x{height}",
            rgba.len()
        ));
    }
    let mut png = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png);
    encoder
        .write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|error| format!("cannot encode PNG: {error}"))?;
    Ok(png)
}

/// Draws the pointer on tightly packed RGBA and encodes the result as PNG.
///
/// The pointer itself is pure black/white, so its BGRA and RGBA byte layouts
/// are identical; the existing scanline rasterizer applies directly.
pub fn encode_rgba_png_with_pointer(
    rgba: &mut [u8],
    width: u32,
    height: u32,
    pointer: Option<(u32, u32)>,
) -> Result<Vec<u8>, String> {
    if let Some((x, y)) = pointer {
        draw_pointer_bgra(rgba, width, height, x, y, pointer_size_for(height));
    }
    encode_rgba_png(rgba, width, height)
}

/// Windows Media Foundation software decoding for the screenshot command.
#[cfg(windows)]
#[allow(unsafe_code)]
pub mod platform {
    use std::path::Path;
    use std::sync::OnceLock;

    use rust_h265::{Decoder, Frame, PixelData, parse_annex_b};
    use windows::Win32::Media::MediaFoundation::{
        CMSH264DecoderMFT, IMFActivate, IMFSample, IMFMediaType, IMFTransform, MFMediaType_Video,
        MFSTARTUP_FULL, MFStartup, MFVideoFormat_H264, MFVideoFormat_HEVC, MFVideoFormat_NV12,
        MFVideoInterlace_Progressive, MFT_CATEGORY_VIDEO_DECODER, MFT_ENUM_FLAG_HARDWARE,
        MFT_ENUM_FLAG_LOCALMFT, MFT_ENUM_FLAG_ASYNCMFT, MFT_ENUM_FLAG_SYNCMFT,
        MFT_ENUM_FLAG_SORTANDFILTER, MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
        MFT_MESSAGE_COMMAND_DRAIN, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
        MFT_MESSAGE_NOTIFY_END_OF_STREAM, MFT_MESSAGE_NOTIFY_START_OF_STREAM,
        MFT_REGISTER_TYPE_INFO, MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample,
        MF_E_TRANSFORM_NEED_MORE_INPUT, MF_E_TRANSFORM_STREAM_CHANGE, MF_MT_COMPRESSED,
        MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
        MF_MT_MINIMUM_DISPLAY_APERTURE, MF_MT_MPEG_SEQUENCE_HEADER, MF_MT_SUBTYPE, MF_TRANSFORM_ASYNC,
        MF_TRANSFORM_ASYNC_UNLOCK, MFTEnumEx, MF_VERSION,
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
        let (png, _, _) = decode_gop_to_png_bytes(frames, is_h264, width, height, None)?;
        std::fs::write(out, png)
            .map_err(|error| format!("cannot write {}: {error}", out.display()))
    }

    /// Decodes the buffered GOP to the last frame in `frames` and returns the
    /// PNG bytes plus the decoded picture dimensions. `pointer` overlays the
    /// arrow at that hotspot when present.
    pub fn decode_gop_to_png_bytes(
        frames: &[AuFrame],
        is_h264: bool,
        width: u32,
        height: u32,
        pointer: Option<(u32, u32)>,
    ) -> Result<(Vec<u8>, u32, u32), String> {
        let Some(last) = frames.last() else {
            return Err("no video buffered yet (is the mirror session streaming?)".to_owned());
        };
        if width == 0 || height == 0 {
            return Err("stream size is not known yet; try again once streaming starts".to_owned());
        }
        let is_h264 = last.is_h264 || is_h264;
        let (mut bgra, picture_width, picture_height) = if is_h264 {
            let frame = decode_h264_gop_to_nv12(frames, width, height)?;
            let bgra = nv12_to_bgra(&frame);
            (bgra, frame.width, frame.height)
        } else {
            decode_hevc_gop_to_bgra(frames)?
        };
        if let Some((x, y)) = pointer {
            super::draw_pointer_bgra(
                &mut bgra,
                picture_width,
                picture_height,
                x,
                y,
                super::pointer_size_for(picture_height),
            );
        }
        let png = encode_png_bytes(&bgra, picture_width, picture_height)?;
        Ok((png, picture_width, picture_height))
    }

    /// 从 Annex-B 帧里提取第一组 SPS/PPS，作为解码器输入类型的序列头。
    /// Media Foundation 的 H.264 解码器只靠带内参数集时可能不产出图像，
    /// 需要在 SetInputType 前通过 `MF_MT_MPEG_SEQUENCE_HEADER` 声明。
    fn h264_sequence_header(frames: &[AuFrame]) -> Option<Vec<u8>> {
        let mut sps: Option<&[u8]> = None;
        let mut pps: Option<&[u8]> = None;
        'frames: for frame in frames {
            let data = &frame.data;
            let mut index = 0;
            while index + 3 <= data.len() {
                let (start, prefix) =
                    if index + 4 <= data.len() && data[index..index + 4] == [0, 0, 0, 1] {
                        (index, 4)
                    } else if data[index..index + 3] == [0, 0, 1] {
                        (index, 3)
                    } else {
                        index += 1;
                        continue;
                    };
                let nal_start = start + prefix;
                let mut next = nal_start;
                while next + 3 <= data.len() {
                    if (next + 4 <= data.len() && data[next..next + 4] == [0, 0, 0, 1])
                        || data[next..next + 3] == [0, 0, 1]
                    {
                        break;
                    }
                    next += 1;
                }
                let end = if next + 3 <= data.len() {
                    next
                } else {
                    data.len()
                };
                if let Some(&header) = data.get(nal_start) {
                    match header & 0x1f {
                        7 if sps.is_none() => sps = Some(&data[nal_start..end]),
                        8 if pps.is_none() => pps = Some(&data[nal_start..end]),
                        _ => {}
                    }
                }
                if sps.is_some() && pps.is_some() {
                    break 'frames;
                }
                index = if end > start { end } else { nal_start };
            }
        }
        let (sps, pps) = (sps?, pps?);
        let mut header = Vec::with_capacity(sps.len() + pps.len() + 8);
        for nal in [sps, pps] {
            header.extend_from_slice(&[0, 0, 0, 1]);
            header.extend_from_slice(nal);
        }
        Some(header)
    }

    /// Decodes an H.264 GOP through the inbox Media Foundation decoder MFT.
    fn decode_h264_gop_to_nv12(
        frames: &[AuFrame],
        width: u32,
        height: u32,
    ) -> Result<Nv12Frame, String> {
        mf_runtime();
        let sequence_header = h264_sequence_header(frames);
        let mut decoder = MftDecoder::new(true, width, height, sequence_header.as_deref())
            .map_err(|error| format!("cannot create the screenshot decoder: {error}"))?;
        let mut newest: Option<Nv12Frame> = None;
        for frame in frames {
            // Synthetic monotonically increasing timestamps: the inbox
            // decoders only use them for B-frame reordering, which the phone
            // stream does not use.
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
        // 截图用的 GOP 是完整的一批帧，必须发结束流并抽出解码器缓存的画面；
        // 只逐帧 ProcessOutput 时，系统 H.264 解码器会把画面攒到结束标记才给出。
        for picture in decoder
            .finish()
            .map_err(|error| format!("the screenshot decoder failed: {error}"))?
        {
            newest = Some(picture);
        }
        newest.ok_or_else(|| {
            "the decoder produced no picture; dump the GOP as .h264 and inspect it with ffplay"
                .to_owned()
        })
    }

    /// Decodes an HEVC GOP with the bundled pure-Rust decoder, so screenshots
    /// do not depend on a Windows HEVC decoder MFT or store extension.
    fn decode_hevc_gop_to_bgra(frames: &[AuFrame]) -> Result<(Vec<u8>, u32, u32), String> {
        let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
        let mut decoder = Decoder::new().with_display_order().with_threads(threads);
        let mut newest: Option<Frame> = None;
        let mut decode_error: Option<String> = None;
        for frame in frames {
            for nal in parse_annex_b(&frame.data) {
                if let Err(error) = decoder.decode_nal(&nal) {
                    decode_error = Some(error.to_string());
                }
            }
            while let Some(picture) = decoder.next_output() {
                newest = Some(picture);
            }
        }
        while let Some(picture) = decoder.flush() {
            newest = Some(picture);
        }
        if let Some(error) = decoder.next_error() {
            decode_error = Some(error.to_string());
        }
        let Some(frame) = newest else {
            return Err(match decode_error {
                Some(error) => format!("the screenshot decoder failed: {error}"),
                None => {
                    "the decoder produced no picture; dump the GOP as .hevc and inspect it with ffplay"
                        .to_owned()
                }
            });
        };
        let bgra = hevc_frame_to_bgra(&frame)?;
        Ok((bgra, frame.width, frame.height))
    }

    /// Converts one decoded HEVC frame to packed BGRA.
    fn hevc_frame_to_bgra(frame: &Frame) -> Result<Vec<u8>, String> {
        let width = frame.width as usize;
        let height = frame.height as usize;
        if width == 0 || height == 0 {
            return Err("the decoder produced an empty picture".to_owned());
        }
        let shift = u32::from(frame.bit_depth.saturating_sub(8));
        let y_plane = hevc_plane_to_8bit(&frame.y, shift);
        let (u_plane, v_plane) = if frame.chroma_format_idc == 0 {
            (None, None)
        } else {
            (
                Some(hevc_plane_to_8bit(&frame.u, shift)),
                Some(hevc_plane_to_8bit(&frame.v, shift)),
            )
        };
        yuv_planes_to_bgra(
            &y_plane,
            u_plane.as_deref(),
            v_plane.as_deref(),
            width,
            height,
            frame.chroma_format_idc,
        )
    }

    /// Scales a 10/12-bit plane down to 8 bits; 8-bit planes pass through.
    fn hevc_plane_to_8bit(plane: &PixelData, shift: u32) -> Vec<u8> {
        match plane {
            PixelData::U8(data) => data.clone(),
            PixelData::U16(data) => data
                .iter()
                .map(|&sample| u8::try_from(sample >> shift).unwrap_or(255))
                .collect(),
        }
    }

    /// Converts planar 8-bit YUV (4:0:0, 4:2:0 or 4:4:4) to tightly packed
    /// BGRA using the same BT.709 limited-range coefficients as NV12.
    fn yuv_planes_to_bgra(
        y_plane: &[u8],
        u_plane: Option<&[u8]>,
        v_plane: Option<&[u8]>,
        width: usize,
        height: usize,
        chroma_format_idc: u32,
    ) -> Result<Vec<u8>, String> {
        let chroma_size = match chroma_format_idc {
            0 => None,
            1 => Some((width.div_ceil(2), height.div_ceil(2))),
            3 => Some((width, height)),
            other => {
                return Err(format!(
                    "unsupported HEVC chroma format {other} (only 4:0:0, 4:2:0 and 4:4:4 are supported)"
                ));
            }
        };
        if y_plane.len() < width * height {
            return Err("the decoder returned a truncated luma plane".to_owned());
        }
        if let Some((chroma_width, chroma_height)) = chroma_size {
            let needed = chroma_width * chroma_height;
            let has_chroma = u_plane.is_some_and(|plane| plane.len() >= needed)
                && v_plane.is_some_and(|plane| plane.len() >= needed);
            if !has_chroma {
                return Err("the decoder returned a truncated chroma plane".to_owned());
            }
        }
        let mut out = vec![0_u8; width * height * 4];
        for row in 0..height {
            let y_row = &y_plane[row * width..(row + 1) * width];
            let out_row = &mut out[row * width * 4..(row + 1) * width * 4];
            for col in 0..width {
                let (u, v) = match (chroma_format_idc, u_plane, v_plane) {
                    (0, _, _) | (_, None, None) => (128, 128),
                    (1, Some(u), Some(v)) => {
                        let cw = width.div_ceil(2);
                        let index = (row / 2) * cw + col / 2;
                        (u[index], v[index])
                    }
                    (_, Some(u), Some(v)) => {
                        let index = row * width + col;
                        (u[index], v[index])
                    }
                    _ => (128, 128),
                };
                let pixel = yuv_to_bgra(y_row[col], u, v);
                out_row[col * 4..col * 4 + 4].copy_from_slice(&pixel);
            }
        }
        Ok(out)
    }

    /// Converts one BT.709 limited-range YUV sample to packed BGRA.
    fn yuv_to_bgra(y: u8, u: u8, v: u8) -> [u8; 4] {
        const Y_OFFSET: i32 = 16;
        const Y_SCALE: i32 = 1192;
        const R_V: i32 = 1836;
        const G_U: i32 = -218;
        const G_V: i32 = -546;
        const B_U: i32 = 2163;
        let yy = (i32::from(y) - Y_OFFSET) * Y_SCALE;
        let u_offset = i32::from(u) - 128;
        let v_offset = i32::from(v) - 128;
        let blue = clamp_u8((yy + B_U * u_offset + 512) >> 10);
        let green = clamp_u8((yy + G_U * u_offset + G_V * v_offset + 512) >> 10);
        let red = clamp_u8((yy + R_V * v_offset + 512) >> 10);
        [blue, green, red, 255]
    }

    /// Software wrapper around the inbox Media Foundation decoder MFT.
    struct MftDecoder {
        transform: IMFTransform,
        /// Whether the MFT allocates its own output samples.
        provides_samples: bool,
    }

    impl MftDecoder {
        /// Creates a system-memory decoder MFT for `codec` at the given size.
        fn new(
            is_h264: bool,
            width: u32,
            height: u32,
            sequence_header: Option<&[u8]>,
        ) -> MfResult<Self> {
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
                if let Some(header) = sequence_header {
                    input.SetBlob(&MF_MT_MPEG_SEQUENCE_HEADER, header)?;
                }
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

        /// 标记输入结束并抽出解码器内部缓存的全部画面。
        fn finish(&mut self) -> MfResult<Vec<Nv12Frame>> {
            // SAFETY: 同步 MFT 的流结束通知；之后 drain 只做输出搬运。
            unsafe {
                self.transform
                    .ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0)?;
                self.transform
                    .ProcessMessage(MFT_MESSAGE_COMMAND_DRAIN, 0)?;
            }
            self.drain()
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
                let coded_width = (size >> 32) as usize;
                let coded_height = (size & 0xFFFF_FFFF) as usize;
                let stride = output
                    .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                    .map_or(coded_width as i32, |value| value as i32);
                let stride_y = stride.unsigned_abs() as usize;
                let stride_uv = stride_y;
                let mut source: *mut u8 = std::ptr::null_mut();
                let mut length = 0_u32;
                buffer.Lock(&raw mut source, None, Some(&raw mut length))?;
                // 系统 H.264 解码器按编码对齐宽度输出（如 544），并用
                // 最小显示区域标出裁剪后的实际画面（如 540）；不裁剪会和
                // 串流元数据尺寸不一致，触控换算也会偏。
                let mut crop_x = 0_usize;
                let mut crop_y = 0_usize;
                let mut width_px = coded_width;
                let mut height_px = coded_height;
                let mut aperture = [0_u8; 16];
                if output
                    .GetBlob(&MF_MT_MINIMUM_DISPLAY_APERTURE, &mut aperture, None)
                    .is_ok()
                {
                    let offset_x =
                        i16::from_le_bytes([aperture[2], aperture[3]]).max(0) as usize;
                    let offset_y =
                        i16::from_le_bytes([aperture[6], aperture[7]]).max(0) as usize;
                    let area_width =
                        i32::from_le_bytes(aperture[8..12].try_into().expect("slice length"));
                    let area_height =
                        i32::from_le_bytes(aperture[12..16].try_into().expect("slice length"));
                    if area_width > 0
                        && area_height > 0
                        && offset_x + area_width as usize <= coded_width
                        && offset_y + area_height as usize <= coded_height
                    {
                        crop_x = offset_x & !1;
                        crop_y = offset_y & !1;
                        width_px = area_width as usize;
                        height_px = area_height as usize;
                    }
                }
                let width = u32::try_from(width_px).unwrap_or(u32::MAX);
                let height = u32::try_from(height_px).unwrap_or(u32::MAX);
                let mut frame = Nv12Frame {
                    width,
                    height,
                    y: vec![0_u8; width_px * height_px],
                    uv: vec![0_u8; width_px * (height_px / 2)],
                    stride_y: width_px,
                    stride_uv: width_px,
                };
                if !source.is_null()
                    && length as usize
                        >= stride_y * coded_height + stride_uv * (coded_height / 2)
                {
                    let bytes = std::slice::from_raw_parts(source, length as usize);
                    let bottom_up = stride < 0;
                    for row in 0..height_px {
                        let logical_row = crop_y + row;
                        let source_row = if bottom_up {
                            coded_height - 1 - logical_row
                        } else {
                            logical_row
                        };
                        let y_src = source_row * stride_y + crop_x;
                        frame.y[row * width_px..(row + 1) * width_px]
                            .copy_from_slice(&bytes[y_src..y_src + width_px]);
                        if row % 2 == 0 {
                            let logical_uv_row = (crop_y + row) / 2;
                            let uv_row = if bottom_up {
                                (coded_height / 2).saturating_sub(1) - logical_uv_row
                            } else {
                                logical_uv_row
                            };
                            let uv_src = stride_y * coded_height + uv_row * stride_uv + crop_x;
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
    fn encode_png_bytes(bgra: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
        use image::ImageEncoder as _;
        let mut rgba = bgra.to_vec();
        for pixel in rgba.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2);
        }
        let mut png = Vec::new();
        let encoder = image::codecs::png::PngEncoder::new(&mut png);
        encoder
            .write_image(&rgba, width, height, image::ExtendedColorType::Rgba8)
            .map_err(|error| format!("cannot encode PNG: {error}"))?;
        Ok(png)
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

    #[test]
    fn hevc_8bit_planes_convert_to_bgra() {
        let y = vec![100_u8; 2 * 2];
        let u = vec![120_u8];
        let v = vec![140_u8];
        let bgra = yuv_planes_to_bgra(&y, Some(&u), Some(&v), 2, 2, 1).unwrap();
        let expected = yuv_to_bgra(100, 120, 140);
        assert_eq!(bgra.len(), 2 * 2 * 4);
        for pixel in bgra.as_chunks::<4>().0 {
            assert_eq!(*pixel, expected);
        }
    }

    #[test]
    fn hevc_10bit_planes_scale_to_8bit() {
        let plane = PixelData::U16(vec![400, 1000]);
        assert_eq!(hevc_plane_to_8bit(&plane, 2), vec![100, 250]);
        assert_eq!(hevc_plane_to_8bit(&PixelData::U8(vec![7]), 2), vec![7]);
    }

    #[test]
    fn hevc_444_planes_convert_per_pixel() {
        let y = vec![100_u8; 4];
        let u = vec![90, 100, 110, 120];
        let v = vec![200, 210, 220, 230];
        let bgra = yuv_planes_to_bgra(&y, Some(&u), Some(&v), 2, 2, 3).unwrap();
        let expected = [
            yuv_to_bgra(100, 90, 200),
            yuv_to_bgra(100, 100, 210),
            yuv_to_bgra(100, 110, 220),
            yuv_to_bgra(100, 120, 230),
        ]
        .concat();
        assert_eq!(bgra, expected);
    }

    #[test]
    fn hevc_rejects_unsupported_or_truncated_planes() {
        let error = yuv_planes_to_bgra(&[0; 4], Some(&[0; 2]), Some(&[0; 2]), 2, 2, 2)
            .unwrap_err();
        assert!(error.contains("unsupported HEVC chroma format 2"), "{error}");
        let error = yuv_planes_to_bgra(&[0; 3], Some(&[0; 1]), Some(&[0; 1]), 2, 2, 1)
            .unwrap_err();
        assert!(error.contains("truncated luma plane"), "{error}");
        let error = yuv_planes_to_bgra(&[0; 4], Some(&[0; 0]), Some(&[0; 1]), 2, 2, 1)
            .unwrap_err();
        assert!(error.contains("truncated chroma plane"), "{error}");
    }

    #[test]
    fn hevc_empty_gop_returns_error() {
        let frame = AuFrame {
            seq: 0,
            is_h264: false,
            keyframe: true,
            data: Vec::new(),
            pts_90khz: None,
            recv_mono_ms: 0,
        };
        let error = decode_hevc_gop_to_bgra(&[frame]).unwrap_err();
        assert!(error.contains("no picture"), "{error}");
    }

    #[test]
    fn encode_png_bytes_round_trips_pointer_overlay() {
        let width = 160_u32;
        let height = 160_u32;
        let mut bgra = vec![10_u8; width as usize * height as usize * 4];
        for pixel in bgra.as_chunks_mut::<4>().0 {
            pixel[3] = 255;
        }
        super::super::draw_pointer_bgra(&mut bgra, width, height, 40, 40, 40);
        let png = encode_png_bytes(&bgra, width, height).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(decoded.dimensions(), (width, height));
        assert_eq!(decoded.get_pixel(45, 50).0, [0, 0, 0, 255]);
        assert_eq!(decoded.get_pixel(100, 100).0, [10, 10, 10, 255]);
    }

    #[test]
    fn h264_sequence_header_uses_annex_b_sps_and_pps() {
        let sps = [
            0x67, 0x64, 0x00, 0x1f, 0xac, 0xb4, 0x04, 0x40, 0x4b, 0xf7, 0xcd, 0xc1, 0x41,
            0x81, 0x41, 0xb4, 0x28, 0x4d, 0x40,
        ];
        let pps = [0x68, 0xee, 0x06, 0xf2, 0xc0];
        let mut data = Vec::new();
        data.extend_from_slice(&[0, 0, 0, 1]);
        data.extend_from_slice(&sps);
        data.extend_from_slice(&[0, 0, 1]);
        data.extend_from_slice(&pps);
        let frames = vec![AuFrame {
            seq: 1,
            is_h264: true,
            keyframe: true,
            data,
            pts_90khz: None,
            recv_mono_ms: 0,
        }];
        let header = h264_sequence_header(&frames).expect("SPS/PPS header");
        let mut expected = vec![0, 0, 0, 1];
        expected.extend_from_slice(&sps);
        expected.extend_from_slice(&[0, 0, 0, 1]);
        expected.extend_from_slice(&pps);
        assert_eq!(header, expected);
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

    /// PNG bytes variant of [`decode_gop_to_png`]; Windows-only as well.
    pub fn decode_gop_to_png_bytes(
        _frames: &[AuFrame],
        _is_h264: bool,
        _width: u32,
        _height: u32,
        _pointer: Option<(u32, u32)>,
    ) -> Result<(Vec<u8>, u32, u32), String> {
        Err("PNG screenshots are Windows-only for now; dump the GOP as .h264 instead".to_owned())
    }
}

#[cfg(test)]
mod pointer_tests {
    use super::*;

    #[test]
    fn pointer_size_is_about_one_twelfth_of_screen_height() {
        assert_eq!(pointer_size_for(2400), 200);
        assert_eq!(pointer_size_for(96), 8);
    }

    #[test]
    fn pointer_draws_black_fill_with_white_outline_and_leaves_background() {
        let width = 160_u32;
        let height = 160_u32;
        let mut bgra = vec![10_u8; width as usize * height as usize * 4];
        for pixel in bgra.as_chunks_mut::<4>().0 {
            pixel[3] = 255;
        }
        draw_pointer_bgra(&mut bgra, width, height, 40, 40, 40);
        let pixel = |x: u32, y: u32| {
            let offset = (y as usize * width as usize + x as usize) * 4;
            [
                bgra[offset],
                bgra[offset + 1],
                bgra[offset + 2],
                bgra[offset + 3],
            ]
        };
        // 箭头内部为黑色填充。
        assert_eq!(pixel(45, 50), [0, 0, 0, 255]);
        // 外沿为白色描边（紧贴内部左侧）。
        assert_eq!(pixel(38, 50), [255, 255, 255, 255]);
        // 远离指针的画面保持不变。
        assert_eq!(pixel(100, 100), [10, 10, 10, 255]);
    }
}
