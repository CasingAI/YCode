/**
 * 远端浏览器观看压缩画面时的主窗口后台节流租约。
 *
 * Web 编码器由桌面渲染进程持有：页面退到后台时 Chromium 默认节流定时器与合成，
 * 会让远端画面停更。这里只在实际有远端观看会话（Host 下发 running:true）期间
 * 临时关闭该 webContents 的后台节流，订阅归零即恢复；不改变 Other webContents。
 * 窗口关闭、渲染进程崩溃或主帧导航/刷新时由 main 主动释放，避免残留标志。
 */
export interface DesktopThrottledWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  setBackgroundThrottling(allowed: boolean): void;
}

export class DesktopPhoneWebEncoderActivity {
  private readonly active = new Map<number, DesktopThrottledWebContents>();

  setActive(contents: DesktopThrottledWebContents, active: boolean): void {
    if (!active) {
      this.release(contents.id);
      return;
    }
    if (this.active.has(contents.id) || contents.isDestroyed()) return;
    this.active.set(contents.id, contents);
    contents.setBackgroundThrottling(false);
  }

  release(webContentsId: number): void {
    const contents = this.active.get(webContentsId);
    if (!contents) return;
    this.active.delete(webContentsId);
    if (!contents.isDestroyed()) {
      contents.setBackgroundThrottling(true);
    }
  }

  releaseAll(): void {
    for (const id of Array.from(this.active.keys())) this.release(id);
  }

  isActive(webContentsId: number): boolean {
    return this.active.has(webContentsId);
  }
}
