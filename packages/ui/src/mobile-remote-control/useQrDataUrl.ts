import { useEffect, useState } from "react";
import QRCode from "qrcode";

/**
 * 把链接生成为二维码 data URL。
 *
 * 二维码只是入口的便捷形式：生成失败返回 null，调用方不渲染二维码，
 * 不影响链接本身可用。
 */
export function useQrDataUrl(url: string | undefined): string | null {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!url) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(url, { width: 440, margin: 2 }).then(
      (dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      },
      () => {
        if (!cancelled) setQrDataUrl(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [url]);

  return qrDataUrl;
}
