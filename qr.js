"use strict";
[["qr", "address", "./"], ["qrSpeak", "addressSpeak", "./speak/"]].forEach(([qrId, addressId, path]) => {
  const url = new URL(path, location.href).href;
  const code = qrcode(0, "M");
  code.addData(url);
  code.make();
  document.getElementById(qrId).innerHTML = code.createSvgTag(8, 24);
  document.getElementById(addressId).textContent = url;
});
