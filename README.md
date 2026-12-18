# 글 다시 보기: 체험판

키보드로 글을 고친 내용을 기기 안에서 살펴보는 기능과 기기 없이 쓰는 안내만 사용할 수 있습니다. 종이 촬영, 영상 분석 및 손글씨 판독은 아직 구현되지 않았습니다.

## 갤럭시 APK 체험판

`review-demo.apk`는 Android 8.0(API 26) 이상을 대상으로 합니다(targetSdk 34). 앱에는 인터넷, 카메라, 마이크 권한이 없습니다. 실제 갤럭시 기기에서 설치나 실행은 아직 확인하지 못했습니다.

1. 갤럭시로 `https://shensidaewoo.github.io/Writing-Review-Demo/android-qr.html`의 QR 코드를 스캔하거나, 갤럭시에서 `https://github.com/ShensiDaewoo/Writing-Review-Demo/releases/latest/download/review-demo.apk`를 엽니다.
2. 다운로드한 APK를 열고 Android의 설치 확인을 따릅니다. 처음에는 브라우저의 "출처를 알 수 없는 앱 설치"를 허용해야 할 수 있습니다. 삼성 "자동 차단"이 켜져 있으면 설치가 막힙니다.

설치는 자동으로 완료되지 않습니다. 이 APK는 Android 표준 debug 키(`%USERPROFILE%\.android\debug.keystore`)로 서명하므로 다음 빌드는 기존 설치본 위에 업데이트됩니다. 0.1.0(일회성 키) 설치본이 있다면 한 번 제거한 뒤 설치합니다. 실제 학생 글은 입력하지 마세요.

### 빌드

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\android\build.ps1" -Jdk <JDK 17 경로> -BuildTools <build-tools 경로> -AndroidJar <android-35\android.jar 경로> -Work <ASCII 작업 경로>
```

### QR 인식 확인

QR 코드를 다른 기기에 띄우고, 컴퓨터에서 `serve.ps1 -Address 127.0.0.1 -Port 8766`을 실행한 뒤 `http://localhost:8766/qr-scan.html`을 엽니다. 카메라 영상은 브라우저 안에서만 처리합니다. QR 해석에는 jsQR 1.4.0(Apache-2.0, `jsQR-LICENSE.txt`)을 사용합니다.
## 아이폰에서 열기

1. 컴퓨터와 아이폰을 같은 Wi-Fi에 연결합니다.
2. 컴퓨터의 PowerShell에서 아래 명령을 실행합니다. `192.168.4.36`은 컴퓨터의 현재 Wi-Fi 주소이며, 네트워크가 바뀌면 새 주소로 바꿉니다.

   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File ".\serve.ps1" -Address "192.168.4.36"
   ```

3. 컴퓨터 브라우저에서 `http://192.168.4.36:8765/qr.html`을 열고 아이폰 카메라로 QR 코드를 스캔합니다.
4. Safari에서 공유 → 홈 화면에 추가 → 추가를 누릅니다. QR 코드만으로 자동 설치되지는 않습니다.

컴퓨터와 서버가 켜져 있어야 하고, 같은 네트워크의 방화벽이나 접속 분리 설정에 따라 연결이 차단될 수 있습니다. 이 체험판은 암호화되지 않은 HTTP를 사용하므로 실제 학생 글을 입력하지 마세요. 홈 화면에 추가해도 오프라인으로 작동하지 않습니다.

## 현재 제한

- 글과 변경 이력은 이 화면의 메모리에만 있으며, 화면을 닫으면 사라집니다.
- 카메라와 마이크를 사용하지 않습니다. 영상 촬영 범위 및 삭제 시간에 대한 안전 조건을 확인하기 전까지 종이 촬영을 제공하지 않습니다.
- 종이 영상에 대한 `video_read` 연동, 선택 구간 외 요청 거절, 손글씨 표본 검증은 아직 수행하지 않았습니다.
- 비교는 문장 단위이며, 띄어쓰기를 기준으로 구절을 비교합니다. 같은 구절이 여러 번 나오는 경우 이동이라고 단정하지 않습니다.
- 학생이 확인하기 전 결과는 확인된 결과에 포함되지 않습니다. 교사 기록과 문장 검색 기능은 없습니다.

검사는 서버를 켠 뒤 컴퓨터 브라우저에서 `http://192.168.4.36:8765/tests.html`을 열어 실행합니다. 30초 이상 걸리는 검사가 있습니다.
