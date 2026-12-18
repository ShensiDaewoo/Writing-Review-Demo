"use strict";
const base = "https://github.com/ShensiDaewoo/Writing-Review-Demo/releases/latest/download/";
[["qr", "download", "address", "review-demo.apk"], ["qrSpeak", "downloadSpeak", "addressSpeak", "speak-demo.apk"]].forEach(([qrId, linkId, addressId, file]) => {
  const url = base + file;
  const code = qrcode(0, "M");
  code.addData(url);
  code.make();
  document.getElementById(qrId).innerHTML = code.createSvgTag(8, 24);
  document.getElementById(linkId).href = url;
  document.getElementById(addressId).textContent = url;
});
