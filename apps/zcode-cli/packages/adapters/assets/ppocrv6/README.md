# PP-OCRv6 offline OCR models

完整版（未做 Int8 量化）PP-OCRv6 模型与字典，随 `tiny-image-worker.cjs` 内嵌分发，运行时从内存加载，不访问网络或用户目录。

- `tiny_det.onnx` / `tiny_rec.onnx` / `tiny_dict.txt`：Tiny 档
- `small_det.onnx` / `small_rec.onnx` / `small_dict.txt`：Small 档（默认）

模型来源：PaddleOCR 官方 PP-OCRv6 模型（Apache License 2.0）。仅保留 Tiny 与 Small 两档，Medium 不随包分发。
