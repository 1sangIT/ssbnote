# 설계와 기술 선택

## 지침서 항목 구분

- **확정 요구사항**: 로컬 우선·로그인/서버 없음, PWA 오프라인, 필기/객체/종이/PDF/검색/백업 기능, 검수 체크리스트.
- **권장 설계(검증 후 확정)**: 읽기·필기·편집 3모드, 계층형 목차, E-Ink, 북마크·링크, 8인치 접힘 기본.
- **미확정(사용자 결정 필요)**: 프로젝트 이름, 저장소 이름, 공개 배포 여부, 용지 옵션, 최종 모드 UI.

## 필기 엔진 후보

| 후보 | 장점 | 단점 | 결정 |
|---|---|---|---|
| Canvas 2D + Pointer Events + perfect-freehand (MIT) | 입력 경로를 직접 통제(팜 리젝션 필수), 획이 단순 좌표라 직렬화 쉬움, 같은 외곽선 경로를 PDF 벡터로 출력 | 선택·변형 UI 직접 구현 | **채택** |
| Fabric.js (MIT) | 객체 편집 내장 | 자체 이벤트 처리가 팜 리젝션과 충돌, 객체 수 많을 때 부담, 직렬화 형식 종속 | 제외 |
| Konva (MIT) | 레이어·변형 내장 | 필기 렌더러는 별도 필요, 의존성 대비 이득 작음 | 제외 |
| SVG만 사용 | DOM 편집 쉬움 | 획이 많으면 느림 | 객체 층만 DOM 사용 |

필기 지연(latency)은 실기기 측정 전까지 알 수 없습니다.

## 라이브러리

| 용도 | 선택 | 라이선스 | 비고 |
|---|---|---|---|
| 빌드 | Vite + TypeScript | MIT / Apache-2.0 | 정적 파일, 하위 경로 배포 |
| PDF 표시 | pdf.js (legacy 빌드) | Apache-2.0 | 구형 태블릿 브라우저 대비, cmap·글꼴·wasm 로컬 포함 |
| PDF 생성 | pdf-lib + fontkit | MIT | 원본 벡터·텍스트 보존. **업데이트가 오래 멈춘 라이브러리**라 교체 가능성을 위해 `src/pdf/export.ts`에 격리 |
| 한글 글꼴 | Noto Sans KR | OFL | subset은 CJK 누락 사례가 있어 전체 포함, `calt`는 공백 추출 오류 때문에 끔 |
| 저장 | idb | ISC | 얇은 IndexedDB 래퍼 |
| ZIP | fflate | MIT | |
| Service Worker | 자체 작성(약 40줄) | - | 빌드 결과 전체 precache, CDN 의존 없음 |
| UI | 프레임워크 없음 | - | 의존성 최소화 |

## 데이터 모델

```
Notebook { id, name, pageOrder[], lastPageId, defaultPaper, …, lastBackupAt, deletedAt }
Page     { id, notebookId, title, section, bookmarked, width, height, paper,
           pdf?{assetId,pageIndex}, pdfText, objects[], strokes[], deletedAt }
Stroke   { id, tool, color, size, pressure, points[x,y,p,…] }   // 페이지 좌표(pt)
Object   text | image{assetId} | link{url|pageId}
Asset    { id, mime, blob }                                      // 불변, 복제 시 공유
```

- Section은 별도 테이블 대신 `Page.section`의 `/` 경로로 표현(계층 구조 확정 전 단순화).
- 좌표는 항상 페이지 좌표이므로 확대·이동·회전과 무관합니다.
- 업데이트 시 보존: DB 버전 업그레이드 블록(`core/db.ts`)과 `normalizePage/Notebook`, 백업 `schemaVersion`.

## 병합

서버가 없으므로 페이지·순서·이름마다 "백업/병합 때 거쳐 온 상태의 해시 목록"을 `meta` 저장소(`sync:<노트북>`)와 백업 파일에 기록합니다. 상대 이력에 내 현재 상태가 있으면 상대가 새것, 반대면 내가 새것, 증명할 수 없으면 충돌(양쪽 보존)입니다. 영구 삭제는 별도 기록(`purged`)으로 전달합니다. 구현: `core/merge.ts`.

## Drive 동기화

지침서의 "Drive API·로그인 제외"를 2026-12-01 사용자 요청으로 변경했습니다. Apps Script 중계(`gas/Code.gs`)를 쓰며 앱에는 OAuth가 없습니다. 자산은 한 번, 상태 JSON은 매번 4MB 조각으로 전송하고, 색인 파일을 마지막에 비교-교체(`baseRev`)로 확정합니다. 병합은 `core/merge.ts`를 재사용합니다.

## 구조

```
src/input/arbiter.ts   펜·터치 중재(DOM 비의존, 단위 테스트)
src/ui/stage.ts        캔버스 4층(배경/객체/잉크/실시간)과 도구
src/render/            획·종이·텍스트·좌표 변환
src/pdf/               가져오기·표시·출력
src/core/              모델·저장·백업·검색·실행 취소
```
