# 배포 방법

앱 코드만 배포합니다.

`npm run build` 결과인 `dist/` 폴더가 전부이며, 상대 경로만 사용해 `https://계정.github.io/저장소/` 같은 하위 경로에서도 동작합니다.

## 공개해도 되는 것

앱 코드만 올라갑니다. 노트·PDF는 각 기기의 브라우저에만 있습니다. 올리기 전에 `git status`로 PDF·`.tournote`·`test-output/`이 없는지 확인하세요.

## GitHub Pages

1. GitHub에서 빈 Public 저장소를 만듭니다(README 추가 안 함).
2. 정리된 `publish` 브랜치를 저장소의 `main`으로 push합니다: `git push <저장소 주소> publish:main`
3. 저장소 **Settings → Pages → Source: GitHub Actions**.
4. **Actions** 탭에서 배포가 끝나면 `https://계정.github.io/저장소/` 접속 → "오프라인 사용 준비가 완료되었습니다" 확인 → 설치.

`.github/workflows/pages.yml`이 빌드·테스트 후 배포합니다. 로컬 `main`의 과거 이력은 올리지 않습니다.

## 업데이트

새 버전을 배포하면 앱에 "새 버전이 준비되었습니다" 알림이 뜨고, **저장 후 업데이트**를 누를 때 적용됩니다. 데이터는 유지되지만 큰 업데이트 전에는 전체 백업을 권장합니다.

## 데이터 구조를 바꿀 때

`src/core/db.ts`의 `DB_VERSION`을 올리고 `upgrade`에 새 블록 추가(기존 저장소 삭제 금지), `SCHEMA_VERSION`과 백업 변환 추가, 이전 백업 파일로 복원 테스트.
