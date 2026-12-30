---
name: index
description: 검토 가능한 계획으로 기존 기록에 의미 인덱스 주제를 배정하고(재개·검증·선택 복원), 주제가 없는 기록을 점검하며, 주제(별칭·이웃·병합과 취소)를 관리한다.
---

실행 요건: Node.js 20.20.0 이상. 이 패키지의 `.mjs` 진입점을 실행하고 `/loaded/whyve/skills/...`는 이 파일의 실제 경로에서 풀어 쓴다. Python, 전역 설치, `--help`, plugin script 읽기는 하지 않는다.

# 의미 인덱스 관리

주제(index key)는 기록을 찾는 데만 쓴다. 주제는 기록의 의미를 보고 당신이 고르고, core가 검증해서 쓴다. 설정과 승인은 [기록 정책](../context/references/recording-policy.md)을 따른다. 기록 파일을 직접 고치지 않는다.

| 저장된 header | 상태 | 뜻 |
|---|---|---|
| `index_keys` 없음 | unreviewed(미검토) | 아직 아무도 고르지 않음 |
| `[]` | none | 검토했으나 맞는 주제 없음. 다시 검토할 수 있음 |
| 키 목록 | assigned | |

`indexKeys`를 생략하면 capture는 미검토, update는 그대로, supersede는 이전 기록의 주제를 이어받는다. `patch.indexKeys: null`은 미검토로 되돌린다.

## 기존 기록에 주제 배정

사용자가 요청할 때 한다. 묶음으로 나눠 하고, 로그는 전체에 하나를 쓴다.

1. 남은 것을 조회한다. 처음에는 작게(가장 중요한 scope의 decision·intent) 시작해 주제가 너무 굵거나 잘지 않은지 확인한 뒤, decision·intent·document 전체, 그다음 나머지를 한다.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan inventory --kind decision --kind intent --limit 20
   ```

   결과에는 카탈로그, 건수, 주제 없는 기록(제목·요약·scope·key)이 담긴다. `--scope S`로 좁히고 `--index-state none`으로 `[]` 기록을 다시 검토한다. 제목과 요약으로 정할 수 없을 때만 본문을 읽는다: `index-plan read --id ID`.

2. 계획을 쓴다. 뜻이 맞으면(동의어 포함) 카탈로그의 키를 재사용한다. 뜻이 다를 때만 노드를 추가한다(`summary`는 120자 이하). 맞는 것이 없으면 `[]`로 두고 억지로 붙이지 않는다. `links`는 선택이다.

   ```bash
   cat > /tmp/whyve-index-plan.json <<'EOF'
   {
     "schema": "whyve-index-plan/v1",
     "actor": "agent/indexer",
     "nodes": [
       { "indexKey": "storage", "name": "Storage", "aliases": ["저장"], "summary": "기록을 어디에 어떻게 저장하는가.", "scopeBody": "저장 방식, 파일 배치, 내구성." }
     ],
     "assignments": [ { "id": "<id>", "indexKeys": ["storage"] } ]
   }
   EOF
   ```

3. 적용한다. `--limit`으로 몇 건 먼저 해 보고 같은 명령을 `--limit` 없이 실행한다. 제한한 실행은 이번에 쓰는 기록의 주제와 연결만 만들고(나머지는 `deferred`), `pending`이 남지 않는 실행에서 전부 만든다. 아직 주제가 없는 보관소에서 제한한 실행의 대상이 `[]`뿐이면, 주제가 하나는 있어야 `[]`를 저장할 수 있으므로 계획의 주제 하나만 만든다.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan apply --plan /tmp/whyve-index-plan.json --log .whyve/index-plan-log.jsonl
   ```

   - 이관을 확정할 때까지 로그를 보관한다. 로그는 `context/` 밖에 둔다.
   - `explicit` 모드: 새 주제와 배정 목록을 먼저 사용자에게 보여 준다. 승인 뒤 `--approved --reference 'MESSAGE'`로 이 계획을 승인한 메시지를 적는다. `auto`/`adaptive`에서는 명령이 정책 승인으로 기록한다. `adaptive`에서 새 어휘가 실제 판단거리라면 먼저 묻는다.
   - `repositoryVault: true`이고 `indexActive: false`: 첫 주제를 만들면 최소 Whyve 버전이 올라가 저장소를 쓰는 다른 클라이언트도 올려야 한다. 사용자에게 물은 뒤 `--confirm-minimum-version`을 더한다.
   - 같은 계획을 다시 적용해도 바뀌지 않는다. 중단됐다면 같은 명령을 다시 실행한다.
   - `conflicts`는 이미 다른 주제가 있거나 Current가 아닌 기록, `failed`는 오류, `stopped`는 주제 말고 다른 것까지 바뀔 뻔한 쓰기다. 우회하지 말고 알린다.
   - `remaining`은 이 실행이 쓰기 전에 센 값에 쓴 내용을 반영한 것이다. `unconfirmed`가 담겨 있어도 위에 보고한 쓰기는 유효하다. 건수는 `inventory`로 확인한다.

4. 검증하고 1로 돌아간다. `verify`가 `ok: true`이고 `remaining.unreviewed.total: 0`일 때만 이관이 끝난 것이다. `inventory` 건수만으로는 확인되지 않는다.

   ```bash
   node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan verify --log .whyve/index-plan-log.jsonl --plan /tmp/whyve-index-plan.json
   ```

   - `integrity.ok: false`는 목록이나 기록이 손상됐다는 뜻이라 건수는 `unconfirmed`다. 문제를 알리고, 목록은 `refresh --fix`로 다시 만든 뒤 다시 검증한다.
   - `plan.notCurrent`는 계획에 있지만 이후 이력이 된 기록이다. 일치로 세지 않고 다시 쓸 수도 없다. 후속 기록에 주제가 필요하면 `inventory`에 나온다.

되돌리기는 이 작업이 써 놓은 상태 그대로인 기록만 이전 주제로 복원한다. 이후에 수정된 기록은 `skipped`로 알리고 그대로 두며, 만든 주제와 연결은 남는다. `bytesDiffer`는 복원했지만 파일 형식이 실행 전과 다른 기록이다(원래 표준 형식이 아니었던 파일). 내용과 주제는 복원된다. `--id ID`로 고른 기록만 되돌릴 수 있다. 승인 방식은 apply와 같다.

```bash
node /loaded/whyve/skills/context/scripts/context_cli.mjs index-plan rollback --log .whyve/index-plan-log.jsonl
```

## 주제가 없는 기록

`list --index-state unreviewed`로 확인하고, `candidates`는 맞춰 보지 못한 것을 `unindexedOutside`로 알려 준다. 쓰기 receipt가 `index.status: "unreviewed"`이면 patch에 `indexKeys`만 담은 `update`로 배정한다. 기록의 수정 시각은 유지된다. 작업이 자연스럽게 끊길 때 남은 것 중 최대 10건을 작은 계획으로 검토한다. `explicit` 모드이거나 다른 프로젝트와 함께 쓰는 보관소라면 임의로 하지 말고 제안한다.

## 주제 관리

먼저 `catalog` 전체를 읽는다. 주제만 바꾸는 요청은 `action: "index"` mutation이며 모든 모드에서 정책 승인으로 충분하다. 한 요청에는 연산 하나를 담는다.

| 필요 | 연산 |
|---|---|
| 주제의 다른 표기 | `{"action":"index_update","indexKey":K,"patch":{"aliases":{"add":["…"]}}}` (`remove`로 삭제) |
| 함께 자주 필요한 두 주제 | `{"action":"index_link","keys":[A,B],"note":"이유"}`; 같은 `keys`로 `index_unlink` |
| 뜻이 같은 두 주제 | `{"action":"index_merge","from":A,"into":B}` |
| 병합 취소 | `{"action":"index_unmerge","indexKey":A}` (나중 병합부터 취소) |

`candidates`는 연결을 한 단계 따라간다. 병합은 두 범위와 기록 일부를 읽은 뒤에만 한다. 기록 header의 옛 키는 그대로 남고 병합한 주제로 해석된다. 첫 병합은 최소 Whyve 버전을 0.6.0으로 올린다. 저장소 보관소에서는 병합 전과 첫 주제(최소 버전이 0.4.0으로 올라간다)를 만들기 전에 사용자에게 묻는다. 거기서는 정책 승인이 `needs_approval`을 돌려준다. 다른 승인과 같은 방법으로 마치거나, 사용자가 상향에 이미 동의했으면 `prepare`에 `--confirm-minimum-version`을 더한다.

```bash
node /loaded/whyve/skills/context/scripts/context_cli.mjs catalog
cat > /tmp/whyve-index-link.json <<'EOF'
{
  "mutation": {
    "action": "index",
    "indexActor": "agent/indexer",
    "catalogDigest": "<catalogDigest>",
    "indexOps": [ { "action": "index_link", "keys": ["storage", "sync"], "note": "동기화 규칙이 저장 배치에 의존한다." } ]
  }
}
EOF
node /loaded/whyve/skills/context/scripts/context_cli.mjs prepare --input /tmp/whyve-index-link.json --policy-decision record --policy-reason 'Maintain the semantic index.' --apply
```
