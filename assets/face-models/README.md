# Face models

Run on this server by `services/punch/faceWorker.js`. Pictures never go to another company.

| File | Does | From | License |
|---|---|---|---|
| `yunet.onnx` | finds the face and its 5 points | OpenCV Zoo, face_detection_yunet_2023mar | MIT |
| `sface.onnx` | turns a face into 128 numbers to compare | OpenCV Zoo, face_recognition_sface_2021dec | Apache 2.0 |
| `minifasnet_v2.onnx`, `minifasnet_v1se.onnx` | tells a real face from a photo or a screen | yakhyo/face-anti-spoofing | Apache 2.0 |
