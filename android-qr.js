"use strict";
const url = "https://github.com/ShensiDaewoo/Writing-Review-Demo/releases/latest/download/review-demo.apk";
const code = qrcode(0, "M");
code.addData(url);
code.make();
document.getElementById("qr").innerHTML = code.createSvgTag(8, 24);
document.getElementById("download").href = url;
document.getElementById("address").textContent = url;