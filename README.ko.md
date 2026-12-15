# BeatPilot

[![CI](https://github.com/GarlicCoding/BeatPilot/actions/workflows/ci.yml/badge.svg)](https://github.com/GarlicCoding/BeatPilot/actions/workflows/ci.yml)
[![Pages](https://github.com/GarlicCoding/BeatPilot/actions/workflows/pages.yml/badge.svg)](https://github.com/GarlicCoding/BeatPilot/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**브라우저에서 돌아가는 4키 리듬게임을 처음부터 직접 만들고, 이 게임을 플레이하는 Python AI
세 가지를 붙인 프로젝트입니다. 화면 픽셀만 보고 치는 OpenCV 비전 AI, NumPy로 직접 구현한
Q-러닝 AI, 그리고 음원을 넣으면 채보를 만들어 주는 오토차터로 구성됩니다.**

[English](README.md) | [한국어](README.ko.md)

**▶ 라이브 데모: https://garliccoding.github.io/BeatPilot/** — 브라우저에서 바로 플레이하거나, 앱으로
설치하거나, *AI 관전*을 눌러 보세요. *(`main`에 푸시할 때마다 GitHub Pages로 자동 배포됩니다.)*

![디버그 오버레이를 켜고 Prism Runner(Lv 8)를 화면 픽셀만으로 플레이하는 비전 AI](docs/media/vision_demo.gif)

*비전 AI가 **Prism Runner**(Lv 8, 150 BPM)를 화면 픽셀만 보고 플레이하는 모습입니다. 초록색은
단타 노트, 주황색은 롱노트 머리, 노란색은 롱노트 몸통으로 인식한 것이고, 숫자는 노트가 판정선에
닿기까지 남은 예측 시간(ms), 빨간 막대는 키를 누르고 있는 상태입니다.*

## 만든 이유

리듬게임은 실시간 시스템을 연습하기에 좋은 소재입니다. 35ms만 어긋나도 플레이어가 느끼고, 같은
규칙을 두 군데서 구현하면 강제로 맞추지 않는 한 결과가 조금씩 달라집니다. BeatPilot은 "이걸
제대로 만들려면 어떻게 해야 할까"에 대한 제 답입니다. 규칙 문서는 하나만 두고, TypeScript와
Python 두 구현을 언어 간 골든 테스트로 묶었습니다. 화면도 두 언어에서 픽셀 단위로 똑같이 그려지게
했고, 그 위에서 AI들의 실력을 재현 가능한 숫자로 측정했습니다.

## 주요 기능

**게임** (`game/`, TypeScript, 프레임워크 없이 구현)
- 4레인(`D F J K`, 모바일은 터치), 단타·롱노트, PERFECT / GREAT / GOOD / MISS 판정, 콤보, 점수,
  S~D 랭크, 배속·싱크(오프셋) 조절과 싱크 보정 도우미.
- 오디오 시계 기반 게임 루프: 곡 시간은 `AudioContext.currentTime`에서 가져오고 키 입력은 누른
  순간의 시각으로 기록하기 때문에, 판정이 화면 프레임레이트에 영향을 받지 않습니다.
- 개인 기록과 타이밍 통계(빠름/느림 분포), 한국어·영어 UI.
- 브라우저 **채보 에디터**: 박자 그리드 스냅, 실행 취소/다시 실행, 단축키, 실시간 검증, 바로
  테스트 플레이, 사람처럼 타이밍이 흔들리는 오토플레이로 난이도 확인, 임시 저장 자동화, JSON
  불러오기/내보내기.
- **PWA**: 앱으로 설치할 수 있고 오프라인에서도 동작합니다(서비스 워커). 아이콘과 공유 이미지도
  직접 만들었습니다.
- **AI 관전 모드**: 완벽하게 치는 오토플레이를 보거나, Python AI가 남긴 리플레이를 불러와 볼 수
  있습니다.

**AI** (`ai/`, Python 패키지 `beatpilot`)
- **비전 AI** — 렌더링된 480×720 화면만 보고 플레이합니다. 색상 마스크, 연결 요소 분석, 프레임
  간 추적으로 스크롤 속도 추정, 판정 시각 예측, 입력 지연 보정, 롱노트 처리까지 직접
  구현했습니다. 채보 데이터는 전혀 읽지 않습니다.
- **강화학습 AI** — 네 레인이 Q-테이블 하나를 공유하는 표 형식 Q-러닝입니다. PyTorch나 강화학습
  라이브러리 없이 NumPy로 직접 구현했고, 표준 `gymnasium` 환경 위에서 동작합니다. 절차적으로
  생성한 채보로만 학습하며, CPU 2코어에서 20초 정도면 학습이 끝납니다.
- **오토차터** — WAV를 넣으면 플레이 가능한 채보가 나옵니다. STFT, 스펙트럴 플럭스 온셋 검출,
  자기상관 템포 추정, 박자 그리드 양자화, 주파수 대역 기반 레인 배치와 연타 방지 규칙, 레벨별
  노트 밀도 조절을 거칩니다. librosa 없이 NumPy/SciPy만 사용합니다.

**모든 음악은 직접 생성합니다.** 모든 곡은 채보를 바탕으로 합성한 음원입니다(킥, 하이햇, 플럭,
패드). 브라우저와 Python 양쪽에서 같은 방식으로 만들어지며, 외부 음원이나 이미지는 하나도 쓰지
않았기 때문에 저작권 문제가 없습니다.

## 결과

모든 수치는 결정론적 Python 시뮬레이터에서 측정했기 때문에, 스크립트를 다시 돌리면 똑같은 결과가
나옵니다.

<!-- RESULTS:START -->
기본 수록곡 5곡, 60 fps, 입력 지연 0 ms 기준 (`python scripts/benchmark.py`로 생성):

| 곡 | 레벨 | BPM | 오토플레이 미스 / 정확도 | 비전 AI 미스 / 정확도 | 강화학습 AI 미스 / 정확도 |
|---|---:|---:|---:|---:|---:|
| Paper Lantern Drift | 2 | 100 | 0 / 100.00% | 0 / 100.00% | 0 / 100.00% |
| Morning Circuit | 4 | 118 | 0 / 100.00% | 0 / 100.00% | 0 / 100.00% |
| Glass Horizon | 6 | 132 | 0 / 100.00% | 0 / 100.00% | 0 / 100.00% |
| Prism Runner | 8 | 150 | 0 / 100.00% | 0 / 100.00% | 0 / 100.00% |
| Kilowatt Comet | 10 | 170 | 0 / 100.00% | 0 / 100.00% | 2 / 99.71% |

비전 AI의 프레임레이트 × 입력 지연별 평균 정확도 (지연 보정 사용, 괄호는 5곡 합계 미스):

| 프레임레이트 | 입력 지연 0 ms | 입력 지연 16 ms | 입력 지연 33 ms |
|---|---:|---:|---:|
| 30 fps | 100.00% (미스 0) | 100.00% (미스 0) | 100.00% (미스 0) |
| 60 fps | 100.00% (미스 0) | 100.00% (미스 0) | 100.00% (미스 0) |
| 120 fps | 100.00% (미스 0) | 100.00% (미스 0) | 100.00% (미스 0) |

전체 표와 측정 조건: [docs/RESULTS.md](docs/RESULTS.md)
<!-- RESULTS:END -->

![벤치마크: 곡별 정확도와 비전 AI의 입력 지연별 정확도](docs/media/benchmark.png)

<!-- AI-RESULTS:START -->
### AI 세 가지 한눈에 보기

| AI | 입력 | 결과 |
|---|---|---|
| 비전 AI | 렌더링된 480×720 화면 + 시각 | **5곡 모두 60 fps와 30 fps에서 정확도 100.00%, 모든 판정 PERFECT.** 스크롤 속도 0.4~1.5 px/ms(속도는 알려 주지 않고 화면에서 직접 측정)와 입력 지연 40 ms(보정 사용)에서도 100% ([ai/results/vision_eval.md](ai/results/vision_eval.md)) |
| 강화학습 AI (Q-러닝) | 특징값 20개 | 절차적으로 생성한 채보로만 400에피소드를 **약 20초** 학습. 한 번도 본 적 없는 기본 수록곡 5곡에서 정확도가 **0%에서 99.88%까지** 올라감(전체 판정 1,713개 기준) (4곡 100%, Kilowatt Comet Lv 10은 99.71%) |
| 오토차터 | WAV 파일 | **5곡 모두 템포를 정확히 추정**, 온셋 검출 **F1 0.990**(±50 ms), 최종 채보 기준 F1 0.978 (원본 채보와 비교, [ai/results/charter_eval.md](ai/results/charter_eval.md)) |

<p align="center"><img src="docs/media/rl_learning_curve.png" alt="강화학습 학습 곡선: 처음 보는 곡에서 정확도가 400에피소드 만에 0%에서 약 100%로 상승" width="720"></p>

### 스크린샷

<table>
  <tr>
    <td><img src="docs/media/game_screenshot_title.png" alt="곡 선택 화면" width="280"></td>
    <td><img src="docs/media/game_screenshot.png" alt="플레이 화면: 오토플레이 관전" width="280"></td>
    <td><img src="docs/media/game_screenshot_result.png" alt="S 랭크, 풀콤보 결과 화면" width="280"></td>
  </tr>
  <tr><td align="center">곡 선택</td><td align="center">플레이 (AI 관전)</td><td align="center">결과</td></tr>
</table>
<!-- AI-RESULTS:END -->

## 기술적으로 신경 쓴 부분

- **규칙 문서는 하나, 구현은 두 언어, 그리고 골든 테스트.** 판정 규칙, 동시 판정 처리 순서, 화면
  규격은 [`docs/SPEC.md`](docs/SPEC.md)와 [`spec/rules.json`](spec/rules.json) 한 곳에만 있습니다.
  TypeScript 엔진과 Python 엔진이 같은 파일을 읽고, **언어 간 골든 테스트**가 같은 리플레이(직접
  만든 경계 사례 + 시드 고정 랜덤 플레이)를 양쪽에 넣어 판정 이벤트와 점수가 완전히 같은지
  확인합니다. 랜덤 시드 2,000개로 두 엔진을 비교하다가 실제로 다른 부분 2가지(롱노트 재입력,
  이벤트 처리 순서)를 찾았고, 둘 다 SPEC §3.1의 명시적인 규칙으로 정리했습니다.
- **결정론적 시뮬레이션.** Python 시뮬레이터는 고정 프레임으로 게임을 돌리고, 입력 지연과 흔들림도
  시드로 고정합니다. 이 문서의 모든 수치를 그대로 재현할 수 있고, AI의 플레이는 리플레이로
  저장해서 브라우저에서 볼 수 있습니다.
- **픽셀 일치 검증.** Python 렌더러(OpenCV)와 웹 렌더러(Canvas 2D)가 225개 장면에서 플레이 화면을
  **픽셀 하나까지 똑같이** 그린다는 것을 자동으로 검증합니다. `devicePixelRatio = 2`인 경우도
  포함합니다([docs/PARITY.md](docs/PARITY.md)). 덕분에 Python 화면으로 개발한 AI가 브라우저 게임도
  그대로 플레이할 수 있습니다.
- **강화학습을 직접 구현.** Q-러닝, ε-greedy 탐색, 상태 이산화, 보상 설계를 모두 직접 짰고, 학습
  곡선과 한 번도 보지 못한 곡에서의 평가 결과를 함께 남겼습니다.
- **librosa 없는 신호 처리.** 오토차터의 신호 처리는 NumPy/SciPy로 직접 구현했고, 정답을 아는
  채보로 온셋 F1을 측정해 평가합니다.
- **코드 품질 관리.** TypeScript strict 모드, ESLint + Prettier, ruff + mypy를 쓰고, GitHub
  Actions가 양쪽의 린트·테스트·빌드를 돌린 뒤 게임을 GitHub Pages에 배포합니다.
  <!-- TESTS:START -->
  **자동 테스트 1,818개**: 게임 쪽 Vitest 1,060개, AI 쪽 pytest 758개이며, 골든·차분·픽셀
  일치 테스트를 포함합니다.
  <!-- TESTS:END -->

구조도(모듈 구성, 게임 루프, 비전 AI 파이프라인, 강화학습 루프, 오토차터)는
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)에 있습니다.

## 기술 스택

| 영역 | 사용 기술 |
|---|---|
| 게임 | TypeScript (strict), Vite, Canvas 2D, Web Audio API, Service Worker, Vitest, ESLint, Prettier |
| AI | Python 3.11+, NumPy, OpenCV, SciPy, Gymnasium, Matplotlib, pytest, ruff, mypy |
| 인프라 | GitHub Actions (CI), GitHub Pages (배포) |

## 빠른 시작

### 게임

```bash
cd game
npm ci
npm run dev      # http://localhost:5173
npm test         # 단위 테스트 + 골든 테스트
npm run build    # game/dist에 배포용 빌드
```

### AI

```bash
pip install -e "ai[dev]"

# 비전 AI가 화면 픽셀만 보고 곡을 플레이한 뒤 점수를 출력
python -m beatpilot.agents.vision --chart charts/prism-runner.json

# 강화학습 AI 학습 (CPU 2코어에서 약 20초)
python -m beatpilot.train_rl

# 음원 파일로 채보 자동 생성
python -m beatpilot.charter input.wav -o out.json --level 6

# 이 문서의 수치와 이미지 다시 만들기
python scripts/benchmark.py     # docs/RESULTS.md, docs/media/benchmark.png, README 표
python scripts/make_media.py    # docs/media/vision_demo.gif (+ 강화학습 학습 곡선 복사)

cd ai && python -m pytest -q    # Python 테스트
```

## 저장소 구조

```
BeatPilot/
├── docs/            SPEC.md (규칙의 단일 기준), ARCHITECTURE.md, RESULTS.md,
│                    PARITY.md, PWA.md, media/ (GIF, 그래프)
├── spec/            rules.json, chart.schema.json, golden/ (언어 간 테스트 케이스)
├── charts/          기본 수록곡 5곡 채보 + index.json (자동 생성, 오리지널 제목)
├── game/            TypeScript 웹 게임 (Vite)
│   └── src/         core/ render/ input/ audio/ ui/ ai/ editor/ records/ i18n/ pwa/
├── ai/              Python 패키지 "beatpilot"
│   ├── beatpilot/   rules, chart, judge, sim, render, env, songgen, chartgen,
│   │                agents/ (vision, rl), charter/ (오토차터)
│   ├── models/      학습된 Q-테이블 (q_table.npy)
│   ├── results/     강화학습 학습 곡선, 비전 AI·오토차터 평가 결과
│   └── tests/
├── scripts/         benchmark.py, make_media.py, 골든·픽셀 일치 검증 도구, 성능 측정
└── .github/         CI, Pages 워크플로
```

## 라이선스

[MIT](LICENSE). 이 저장소의 코드, 채보, 음악, 이미지는 모두 직접 만든 것입니다. 음악은 채보에서
합성하므로 저작권이 있는 음원은 포함되어 있지 않습니다.
