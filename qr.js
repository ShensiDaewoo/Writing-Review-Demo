"use strict";
const url = location.origin + "/";
const code = qrcode(0, "M");
code.addData(url);
code.make();
document.getElementById("qr").innerHTML = code.createSvgTag(8, 24);
document.getElementById("address").textContent = url;
