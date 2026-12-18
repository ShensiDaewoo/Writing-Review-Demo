"use strict";
const EXPECTED_URL = "https://github.com/ShensiDaewoo/Writing-Review-Demo/releases/latest/download/review-demo.apk";
const video = document.getElementById("video");
const canvas = document.getElementById("frame");
const context = canvas.getContext("2d", { willReadFrequently: true });
const status = document.getElementById("status");
const result = document.getElementById("result");
const startButton = document.getElementById("start");
const stopButton = document.getElementById("stop");
let stream = null;
let timer = 0;

function stopCamera() {
  clearTimeout(timer);
  if (stream) stream.getTracks().forEach((track) => track.stop());
  stream = null;
  video.srcObject = null;
  startButton.disabled = false;
  stopButton.disabled = true;
}

function showResult(text) {
  result.textContent = "";
  const label = document.createElement("strong");
  label.textContent = text === EXPECTED_URL ? "설치 주소와 일치합니다: " : "인식한 내용(설치 주소와 다름): ";
  const value = document.createElement("code");
  value.textContent = text;
  result.append(label, value);
}

function scan() {
  if (!stream) return;
  if (video.readyState >= video.HAVE_ENOUGH_DATA && video.videoWidth > 0) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    context.drawImage(video, 0, 0);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(image.data, image.width, image.height, { inversionAttempts: "attemptBoth" });
    context.clearRect(0, 0, canvas.width, canvas.height);
    if (code && code.data) {
      showResult(code.data);
      status.textContent = "QR 코드를 인식해서 카메라를 껐습니다.";
      stopCamera();
      return;
    }
  }
  timer = setTimeout(scan, 200);
}

startButton.addEventListener("click", async () => {
  if (!navigator.mediaDevices || !window.isSecureContext) {
    status.textContent = "이 주소에서는 카메라를 쓸 수 없습니다. http://localhost 주소로 열어 주세요.";
    return;
  }
  startButton.disabled = true;
  result.textContent = "";
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    video.srcObject = stream;
    await video.play();
    stopButton.disabled = false;
    status.textContent = "QR 코드를 찾는 중입니다.";
    scan();
  } catch (error) {
    stopCamera();
    status.textContent = "카메라를 켜지 못했습니다: " + error.name;
  }
});
stopButton.addEventListener("click", () => {
  stopCamera();
  status.textContent = "카메라가 꺼져 있습니다.";
});
window.addEventListener("pagehide", stopCamera);