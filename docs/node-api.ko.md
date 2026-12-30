# TypeScript 코어와 CLI 사용

Whyve 0.5.0은 `context-common/v3` 기록 규약을 다루는 TypeScript 코어를 제공합니다.
`@whyve/context` 패키지 하나에 코어, 컴파일된 CLI, 타입 선언, agent 진입점이 들어 있습니다.
Node.js **20.20.0 이상**이 필요하며 런타임 의존성, native addon, Python, Electron, Git,
plugin 설치, 네트워크가 필요하지 않습니다. 기록 형식의 기준은
[docs/record-model.md](record-model.md)이고 `whyve schema [KIND]`가 JSON으로 출력합니다.

## 로컬 패키지 설치

```sh
# Whyve 저장소에서 패키지 생성 (개발 의존성은 여기서만 필요)
npm ci
npm test
npm pack --pack-destination /path/to/packages

# 독립 소비자에서 실제 tarball 설치
npm install /path/to/packages/whyve-context-0.5.0.tgz
npx --no-install whyve init --vault /path/to/existing/vault --features decision,intent,document
npx --no-install whyve list --vault /path/to/existing/vault --kind decision
```

같은 tarball로 전역 CLI 설치도 됩니다. 이 문서는 npm 공개 배포를 뜻하지 않습니다.
plugin checkout에는 컴파일된 `plugins/whyve/dist/`가 들어 있고 `.mjs` 스크립트가 같은 CLI를 씁니다.

## Host API

```ts
import { createWhyve } from '@whyve/context';
import type { RecordInput } from '@whyve/context';

const whyve = createWhyve({ vault: '/path/to/vault', project: '/path/to/project' });
// 사용자가 프로젝트 설정을 고르거나 바꿀 때만 실행한다.
await whyve.initialize({ features: ['decision'], approvalMode: 'explicit' });

const record: RecordInput = {
  kind: 'decision', title: '기록을 로컬 파일로 저장', scope: 'app/storage', key: 'storage-backend',
  body: { decision: '기록을 로컬 Markdown 파일로 저장한다.', rationale: '앱이 오프라인에서도 동작해야 한다.' },
  headers: { 'howse.thread': 'thread/0ba5' },
};
let result = await whyve.prepare({ mutation: { action: 'capture', record }, authorization: { source: 'user', references: ['msg/d385'] } });
if (result.status === 'needs_review') {
  // 기존 기록은 호출자의 모델이 실제 본문을 보고 판단한다.
  const page = await whyve.compare({ record });
  const judgments = page.items.filter(i => i.mandatory).map(i => ({ id: i.row.fields.id, judgment: 'separate' as const, reason: '본문을 보니 다른 질문이다.' }));
  result = await whyve.prepare({ mutation: { action: 'capture', record }, authorization: { source: 'user' }, comparison: page.receipt, semanticReview: { judgments } });
}
if (result.status === 'prepared') {
  const receipt = await whyve.apply(result.handle);   // { status: 'applied', recordId, changedPaths, qualityFlags, … }
  const page = await whyve.list({ kinds: ['decision'], scope: { value: 'app', match: 'overlap' } });
  console.log(page.items.map(row => row.fields.title), (await whyve.read(receipt.recordId)).sections.Decision);
}
```

[실행 가능한 예제](../examples/consumer.cjs)는 이 흐름을 끝까지 실행하고 빈 `PATH`로 같은 vault를
CLI에서 다시 읽습니다.

라이브러리 호출자는 `vault`와 필요하면 `project`를 넘깁니다(`project`는 `.whyve/config.json`을
고르며, `project`만 주면 설정된 vault를 씁니다). 코어는 `process.cwd()`나 환경 변수를 바꾸지 않습니다.
디렉터리는 이미 있어야 하고 호출한 OS 사용자가 쓸 수 있어야 합니다. 읽기도 vault lock을 잡아 중단된
transaction을 보지 않습니다. 한 사용자의 프로세스끼리 조율하는 규약이며 다중 사용자 접근 서비스가 아닙니다.

| Method | 계약 |
|---|---|
| `capabilities()` | 버전, protocol, kind, 한도, regex subset, method 목록. |
| `status()` | vault 형식(`context-common/v3`, `context-common/v2`, `uninitialized`), `writable`, 모드, 활성·등록 kind, index digest. |
| `list(options)` | 정확한 필터로 index 행을 돌려줌: `kinds`, `state`, `scope {value, match}`, `key`, `keywords`, `ids`, `textContains`(제목·요약 부분 문자열), `created`/`updated` 범위, `headers`, `order`, `limit`(≤ 100), `cursor`. 결과는 `items`, `coverage`, `nextCursor`. 순위와 본문 읽기는 없음. |
| `searchHeaders(options)` | header block만 읽음. 조건 `eq`, `contains`, `regex`(RE2 계열 subset, `i` flag), `select`로 값 반환. 한 번에 최대 500개 파일. |
| `read(id, {sections?, maxBytes?, cursor?, raw?})` | 실제 section, source, header, quality flag, `authority`, `doNotFollow`, `lifecycle`, `contentDigest`. 큰 본문은 `nextCursor`로 이어 읽고 `complete`로 완결 여부를 확인. |
| `checkSlot(record, options?)` | prepare와 apply가 쓰는 같은 규칙으로 slot 점유를 미리 확인. |
| `compare({record, action?, targetId?, expand?})` | 필수 비교 집합(supersede 대상, slot 점유 기록, typed 참조)을 완전한 본문과 함께, 선택 확장과 읽은 내용을 묶는 `receipt`까지 돌려줌. |
| `validateReadReceipt(receipt)` | 비교한 파일이 그대로인지 확인. |
| `prepare({mutation, authorization, comparison?, semanticReview?})` | 검증·렌더링 후 preview를 고정: `prepared`, `needs_approval`, `needs_review`, `needs_archive`. |
| `prepare({preparedHandle, authorization})` | `needs_approval` preview를 새 승인으로 완성. 고정된 mutation을 다시 계획할 뿐 새 의미로 다시 만들지 않음. |
| `apply(handle)` | vault lock 아래에서 설정, registry, runtime, 파일 digest를 다시 확인하고 기록과 index를 journal transaction 하나로 씀. 반복하면 `already_applied`. |
| `initialize`, `settings`, `refresh(fix?)`, `recoverRuntime`, `adoptLegacy` | 설정, 설정 조회, 무결성 확인과 index 재생성, 비정상 종료 복구, 이전 runtime 인계. |

mutation은 `capture`, `update`, `supersede`, `retire`, `discard`, `rename`입니다.
`expectedDigest`에는 `read`나 `compare`의 `contentDigest`를 넣습니다. 빠진 선택 section(취지,
근거, 대안 등)은 `qualityFlags`로 돌려줄 뿐 쓰기를 거부하지 않습니다. 본문이 256 KiB를 넘으면
`needs_archive`와 ARCHIVE chunk 제안이 나옵니다.

## 색인 불일치

`list`, `candidates`, `compare`는 영역 목록을 기록 파일명과 대조하고, `indexState`를 준 `list`와
주제를 준 `candidates`는 주제 목록도 확인합니다. 목록과 파일이 어긋나면 파일에서 확인한 내용을
포함하고 응답에 알립니다.

- `list`와 `candidates`는 `coverage.unqueried`에 `{kind, reason: "index_mismatch", recovery:
  "refresh --fix"}`를 담고 `coverage.complete`가 false입니다. `list`는 `warnings`에도 넣고
  `total`과 `remaining`을 null로 돌려줍니다.
- `compare`는 비교 집합을 파일에서 구하고 `warnings: [{code: "index_mismatch", kind,
  recovery}]`를 붙입니다.

`refresh({fix: true})`(`whyve refresh --fix`)로 색인을 다시 만듭니다. `indexState` 없이
`indexKeys`만 준 `list`는 주제 목록을 그대로 읽습니다. 파일명과 ID는 맞고 범위·키·제목만 틀린
줄은 `refresh`로만 확인됩니다.

## 프로젝트 설정

프로젝트 설정의 기준은 `.whyve/config.json`이며, 생성되는 `AGENTS.md`/`CLAUDE.md` 지침과
기록 index와는 따로 둡니다. 여러 프로젝트가 vault 하나를 공유해도 기능 선택과 승인 모드는
프로젝트마다 다릅니다. `$whyve:init`을 다시 실행하면 생략한 설정은 그대로 두고, 기존 프로젝트는
명시적 승인을 유지한 채 등록된 기능을 가져옵니다.

## 의미 판단

코어는 점수나 hash로 의미를 추론하지 않습니다. capture나 supersede에 필수 비교 기록이 있으면
`prepare`가 `needs_review`를 돌려줍니다. 호출자는 `compare`를 실행하고, 모델이 전달된 본문을 보고
각 필수 기록을 `same | separate | support | conflict | replace | unclear`로 판단한 뒤 receipt와 판단을
넣어 다시 prepare합니다. supersede 대상은 `replace`(또는 `same`), 나머지 필수 기록은 `separate`나
`support`여야 합니다. receipt가 읽은 파일과 index는 준비된 쓰기의 전제 조건이 되므로 그 사이 바뀌면
`stale_reference`가 됩니다. 필수 기록이 없으면 비교 없이 씁니다.

## 승인

모든 쓰기에는 `{source:'user', references?, meaning?}` 또는
`{source:'policy', decision:'record'|'ask', reason}`이 필요합니다. 사용자 승인은 모든 모드에서
받습니다. `explicit` 모드(또는 설정 없음)에서 정책 승인은 `needs_approval`이 되고, `auto`와
`adaptive`는 설정된 vault에 대해 `decision:'record'`를 받으며 `ask`는 `needs_approval`이 됩니다.
`prepare({preparedHandle, authorization:{source:'user'}})`로 완성합니다. 승인은 호출자가 보증하는
값이며 인증 서비스가 아닙니다.

## CLI

모든 명령은 JSON envelope 하나(`{"ok":true,"result":…}` 또는 `{"ok":false,"error":…}`)를
출력합니다. 종료 코드는 0 성공, 2 사용법·schema, 3 없음, 5 충돌·승인, 6 무결성, 1 예상하지 못한
오류입니다. `whyve KIND COMMAND …`는 `list`/`search-headers`를 한 kind로 좁히고,
`whyve KIND init`은 그 기능을 켭니다.

```sh
whyve list --kind decision --scope app --scope-match overlap --key storage-backend
whyve read ctx_… --section Decision
whyve compare --input compare.json            # {record, action?, targetId?, expand?}
whyve prepare --input write.json --approved --reference msg/d385 --apply
whyve prepare --input write.json --policy-decision record --policy-reason '확인된 테스트 결과'
whyve prepare --input handle.json --approved --apply   # {"preparedHandle":"prep_…"}
whyve refresh --fix
```

## 오류와 복구

라이브러리 오류는 `code`, `details`, `exitCode`, `envelope()`를 가진 `WhyveError`입니다. 자주 보는
code: `digest_conflict`(읽은 뒤 기록이 바뀜), `stale_reference`/`stale_input`, `project_policy_changed`,
`feature_disabled`, `approval_required`, `migration_required`(v2 vault), `cursor_invalid`/`cursor_stale`.
쓰던 프로세스가 죽으면 `recoverRuntime()`/`whyve runtime recover`가 PID 종료를 확인하고 journal을
되돌립니다. Electron에서는 main process, utility process, Node worker에서 라이브러리를 쓰고 쓰기
가능한 vault는 읽기 전용 ASAR 밖에 둡니다.

## 의미 인덱스

`catalog()`는 전체 Current 노드와 `catalogDigest`를 반환합니다.
`list()`에 `indexKeys`와 `match: "all"`(기본값, 교집합) 또는
`"any"`(합집합)를 지정합니다. `coverage.unindexedCount`는 조회
종류 전체의 미배정 Current 기록 수입니다. 기존 정확 필터로 그 기록도
조회할 수 있습니다. `read(id).indexKeys`는 항상 배열이며,
`read(id).headers.index_keys`는 "미검토"(header 없음)와 "맞는 주제 없음"(`[]`)을 구분합니다.
`list({indexState: 'unreviewed' | 'none' | 'assigned'})`로 그 상태를 거릅니다.

신규 기록의 `record`, 대체 기록의 `successor`, 수정의 `patch`에
`indexKeys`를 넣습니다. `[]`는 맞는 주제가 없다는 기록입니다. 생략하면 신규는 미검토,
수정은 기존 배정 유지, 교체는 이전 기록의 주제 상속이며 `patch.indexKeys: null`은
미검토로 되돌립니다. prepare 결과와 쓰기 receipt는 `index: {status, keys, inherited}`
(`assigned`, `none`, `unreviewed`, `not_active`)를 돌려줍니다. 배정만 바꾸는 수정은 `updatedAt`을 유지하므로
`updated` 범위와 `order: "recent"` 순서가 달라지지 않습니다. 기존 기록에 색인을
붙일 때는 patch의 기록 변경을 `indexKeys`만으로 보냅니다(`indexOps` 같은 노드
필드는 함께 보낼 수 있습니다). 기록의 다른 내용이 바뀌면 `updatedAt`이 갱신됩니다.
노드를 바꿀 때는 mutation에 `indexOps`,
`indexActor`, `catalogDigest`를 함께 제출합니다. 묶음은 기록의 승인
규칙을 따릅니다. 단독 노드 관리는 `mutation.action: "index"`와
`applyIndex()`에 넘기는 전용 `iprep_` 핸들을 사용합니다.
`explicit` 모드에서도 단독 노드 작업은 정책 결정 `record`로
진행할 수 있습니다. 기존 기록 핸들은 `apply()`에 넘기면
`WriteReceipt.recordId`를 반환합니다.

`stale_input`이 오면 최신 카탈로그로 다시 매칭해 준비합니다.
`refresh --fix`는 정본에서 파생 파일을 다시 만듭니다.
의미 인덱스 쓰기는 로컬 v3 볼트에서 지원합니다.

### 주제 연결과 병합

`capabilities().indexOps`가 지원 연산을 알려 줍니다: `index_create`,
`index_update`(이름, 요약, 범위, 별칭 추가·삭제), `index_link`·`index_unlink`(설명이 있는
양방향 이웃 하나), `index_merge`·`index_unmerge`. 병합은 `from`을 `into`로 은퇴시키고
이름을 별칭으로 옮깁니다. 기록 header의 키는 고치지 않으며 옛 키는 현행 주제로 해석됩니다.
첫 병합은 vault의 최소 Whyve 버전을 0.6.0으로 올립니다. 저장소 보관소에서 첫 주제를
만들거나 처음 병합하는 `prepare`는 정책 승인이면 `needs_approval`을 돌려줍니다. 사용자가
상향에 동의했으면 `confirmMinimumVersion: true`(CLI `--confirm-minimum-version`)를 전달합니다. `index_unmerge`는 병합 대상이 아직
현행일 때 주제를 되살립니다.

## 관련 후보

`candidates(request)`는 `record`(`action`, `targetId`), `scope`, `key`, `ids`, `indexKeys`,
`neighbors`(기본 true), `keywords`, `textContains`의 합집합을 메타데이터로 돌려줍니다.
`kinds`로 종류를 제한합니다(기본 decision, intent, document, term, assumption). 항목마다
일치 `reasons`와 필수 비교 여부가 있고 필수 대상이 먼저입니다. 순위로 빼지 않으므로
`nextCursor`를 따라갑니다. `coverage`는 `byReason`, `otherKinds`, `unindexedOutside`(어느
단서에도 안 걸린 주제 없는 현행 기록), `unqueried`, `unresolvedIndexKeys`, `unresolvedIds`를
알려 줍니다. `unresolvedIds`는 지정했거나(`ids`, 대상, 타입 참조) 필수인데 이 보관소에서
찾지 못한 기록 ID이며, 있으면 `complete`가 false입니다. 읽지 않은 kind, 손상 영역,
오래된 색인의 기록은 `read(id)`와 같은 방식으로 찾아봅니다.
`coverage.complete`는 준 단서의 범위만 뜻합니다. 판단은 본문으로 합니다: 초안은
`compare({record, expand: {ids}})`, 그 외는 `read(id)`.

## 색인 계획(index-plan)

`indexPlanInventory`, `indexPlanRead`, `indexPlanApply`, `indexPlanVerify`,
`indexPlanRollback`(CLI `whyve index-plan …`)은 호출자가 쓴 계획으로 기존 기록에 주제를
붙입니다.

```json
{"schema":"whyve-index-plan/v1","actor":"agent/indexer",
 "nodes":[{"indexKey":"storage","name":"Storage","summary":"Where records are stored.","scopeBody":"Storage backends."}],
 "assignments":[{"id":"ctx_…","indexKeys":["storage"]}],
 "links":[]}
```

`howse-index-plan/v1` 계획도 읽습니다. 적용은 주제가 없는 기록에만, `prepare`/`apply`로 한
건씩 쓰며 preview가 `index_keys` 외의 것을 바꾸면 멈춥니다. 쓰기 전에 기록의 digest와 이전
키를 적용 로그에 남기므로 중단 후 다시 실행하고 검증하고 되돌릴 수 있습니다(이 작업이 써
놓은 바이트 그대로인 기록만 되돌립니다). `limit`을 준 실행은 `pending`이 남지 않는 실행
전까지 그 기록에 필요한 주제와 연결만 만듭니다(`deferred`). 적용과 복원의 `remaining`은 쓰기
전에 센 값에 쓴 내용을 반영하며(`basis: "before_writes"`), 셀 수 없으면 `unconfirmed`를
담습니다. 실행 전 파일이 표준 형식이 아니었던 기록은 복원 뒤 `bytesDiffer`에 남깁니다. 주제가
없는 보관소에서 제한한 실행의 대상이 `[]`뿐이면 계획의 주제 하나만 만듭니다. `verify`는 이력이
된 계획 대상을 일치로 세지 않고 `plan.notCurrent`에 담으며, 무결성 점검이 실패하면
`remaining`을 `unconfirmed`로 둡니다. `explicit` 모드는 `approved`와 `references`가,
저장소 보관소의 첫 주제는 `confirmMinimumVersion`이 필요합니다.
