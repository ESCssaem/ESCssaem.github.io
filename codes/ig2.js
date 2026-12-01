// 접속 코드 관리(codes/) 안의 통합과학2 칸. 화면은 admin.js가 IG1과 같은 codeRow·editBox로 그리고, 여기서는 서버·GitHub만 다룬다.
// - 로그인: 금고의 {teacherCode}로 /params → /session(authKey) → AR로 keys.json의 admin을 연다. 따로 로그인 화면·토큰·키트는 없다.
// - 저장: main 커밋 하나를 고정해 그 커밋의 ig2/keys.json·codes/vault.json을 읽고 → 서버 prepare → 한 커밋(force 없이) → 서버 commit.
//   교사 코드가 바뀌면 금고의 teacherCode도 같은 커밋에 넣어 다음 공통 로그인이 새 코드로 열리게 한다(새 authKey는 지금 saltA·iter로 만든다).
// - PATCH 결과가 불분명하면(네트워크 끊김·5xx) 임의로 성공·실패 처리하지 않고 서버 /commit·/abort(서버가 원격을 직접 읽음)로 맞춘다.
// - 암호 함수는 ig2/admin-v2.js의 IG2Core. bearer·AR·코드는 메모리에만 두고, 잠그면 로그아웃하고 AR을 0으로 지운다.
(() => {
  "use strict";
  const C = globalThis.IG2Core, V = globalThis.EscVault;
  const API = "https://science-educator-card.escssaem.chatgpt.site/api/ig2-admin";
  const REPO = "https://api.github.com/repos/ESCssaem/ESCssaem.github.io";
  const KEYS = "ig2/keys.json", VAULT = "codes/vault.json";
  const EDS = ["teacher", "colleague", "student"];
  const enc = new TextEncoder(), dec = new TextDecoder();
  const hex = (n) => C.toHex(crypto.getRandomValues(new Uint8Array(n)));
  const stale = () => new DOMException("stale", "AbortError");
  const isAbort = (e) => !!e && e.name === "AbortError";
  const why = (e) => (e && e.message) || String(e);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const ghWhy = (s) => ({ 401: "토큰이 맞지 않거나 만료되었습니다.", 403: "토큰에 이 저장소 쓰기 권한(Contents: Read and write)이 없습니다.", 404: "토큰이 이 저장소에 접근할 수 없습니다.", 409: "그 사이 저장소가 바뀌었습니다.", 422: "그 사이 저장소가 바뀌었습니다." })[s] || "GitHub 오류 " + s;
  const vaultText = (v) => JSON.stringify(v, null, 1) + "\n";

  // git blob sha(= contents API의 sha): SHA-1("blob <길이>\0" ‖ 바이트). 읽은 바이트가 그 sha 그대로인지 확인하고, DRY에서는 sha를 만든다.
  async function blobSha(bytes) {
    const head = enc.encode("blob " + bytes.length + "\0"), all = new Uint8Array(head.length + bytes.length);
    all.set(head); all.set(bytes, head.length);
    return C.toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", all)));
  }

  // o: {id, secret, dry, token(), vaultPub(), readSecret(vault), onVault(vault, secret), onState()}
  function start(o) {
    const S = { gen: 0, ctl: new AbortController(), closed: false, busy: false, code: o.secret.teacherCode, params: null,
      bearer: null, ar: null, arId: null, expiresAt: 0, timer: 0, meta: null, phase: "loading", note: "불러오는 중…", pending: null, serverPending: null };
    const alive = (g) => { if (g !== S.gen) throw stale(); };
    const notify = () => { if (!S.closed) o.onState(); };

    async function api(path, body, token) {
      const init = { method: body === undefined ? "GET" : "POST", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: S.ctl.signal };
      if (body !== undefined) {
        init.headers = { "Content-Type": "application/json" };
        if (token) init.headers.Authorization = "Bearer " + token;
        init.body = JSON.stringify(body);
      }
      const r = await fetch(API + path, init);
      return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
    }
    const apiError = (r) => new Error((r.data && r.data.error) || "통합과학2 서버 요청 실패 (HTTP " + r.status + ")");

    const gh = (method, path, body) => fetch(REPO + path, {
      method, cache: "no-store", referrerPolicy: "no-referrer", signal: S.ctl.signal, body: body && JSON.stringify(body),
      headers: { Authorization: "Bearer " + o.token(), Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    async function ghJson(method, path, body) {
      const r = await gh(method, path, body);
      if (!r.ok) throw new Error(ghWhy(r.status));
      return r.json();
    }
    // 고정한 커밋(ref)에서 파일 원본 바이트와 blob sha
    async function readAt(path, ref) {
      if (o.dry) {
        const r = await fetch("../" + path, { cache: "no-cache", signal: S.ctl.signal });
        if (!r.ok) throw new Error(path + " " + r.status);
        const bytes = new Uint8Array(await r.arrayBuffer());
        return { bytes, text: dec.decode(bytes), sha: await blobSha(bytes) };
      }
      const f = await ghJson("GET", "/contents/" + encodeURI(path) + "?ref=" + ref);
      const bytes = C.unb64(String(f.content || "").replace(/\s+/g, ""));
      if (f.encoding !== "base64" || (await blobSha(bytes)) !== f.sha) throw new Error(path + "을(를) GitHub에서 온전히 읽지 못했습니다.");
      return { bytes, text: dec.decode(bytes), sha: f.sha };
    }
    // 화면에 보일 keys.json: 토큰이 있으면 GitHub main 그대로, 없으면 Pages(캐시) → arId가 다르면 GitHub(비인증)
    async function keysDoc(wantArId, remoteOnly = false) {
      if (o.token() && !o.dry) return JSON.parse((await readAt(KEYS, "main")).text);
      if (!remoteOnly) {
        try {
          const doc = await (await fetch("../" + KEYS, { cache: "no-cache", signal: S.ctl.signal })).json();
          if (doc.arId === wantArId) return doc;
        } catch (e) { if (isAbort(e)) throw e; }
      }
      const r = await fetch(REPO + "/contents/" + KEYS + "?ref=main", { headers: { Accept: "application/vnd.github+json" }, cache: "no-store", referrerPolicy: "no-referrer", signal: S.ctl.signal });
      if (!r.ok) throw new Error("keys.json을 읽지 못했습니다 (HTTP " + r.status + ")");
      const d = JSON.parse(dec.decode(C.unb64(String((await r.json()).content).replace(/\s+/g, ""))));
      if (d.arId !== wantArId) throw new Error("공개 keys.json이 아직 서버 상태와 다릅니다. 1~2분 뒤 다시 불러와 주세요.");
      return d;
    }

    // ----- 세션 -----
    function dropSession(logout) {
      clearTimeout(S.timer);
      if (logout && S.bearer) fetch(API + "/logout", { method: "POST", keepalive: true, credentials: "omit", referrerPolicy: "no-referrer", headers: { "Content-Type": "application/json", Authorization: "Bearer " + S.bearer }, body: "{}" }).catch(() => {});
      if (S.ar) S.ar.fill(0);
      S.bearer = null; S.ar = null; S.expiresAt = 0;
    }
    // 금고의 교사 코드로 로그인. 진행 중인 교사 코드 변경이 있으면 새 코드도 시도한다(서버가 이미 확정했을 수 있음).
    async function login(g) {
      const pr = await api("/params"); alive(g);
      if (!pr.ok) throw new Error("통합과학2 관리 서버에 연결하지 못했습니다 (HTTP " + pr.status + ")");
      if (!pr.data.configured) throw new Error("통합과학2 관리 서버가 아직 등록되지 않았습니다.");
      S.params = pr.data;
      const codes = [...new Set([S.code, S.pending && S.pending.teacherChanged ? S.pending.code : null].filter(Boolean))];
      let last = null;
      for (const code of codes) {
        const authKey = await C.authKeyOf(code, pr.data.saltA, pr.data.iter); alive(g);
        const r = await api("/session", { authKey }); alive(g);
        if (r.ok) {
          dropSession(true);
          S.bearer = r.data.bearer; S.ar = C.fromHex(r.data.ar); S.arId = r.data.arId; S.serverPending = r.data.pending || null; S.expiresAt = r.data.expiresAt;
          S.timer = setTimeout(() => dropSession(false), Math.max(0, r.data.expiresAt - Date.now()));
          return { code, reconciled: r.data.reconciled };
        }
        last = r;
        if (r.status !== 401 && r.status !== 403) break;
      }
      if (last.status === 401 || last.status === 403) throw new Error("금고에 있는 통합과학2 교사 코드로 서버에 로그인하지 못했습니다. Mac에서 금고 등록을 확인해 주세요.");
      throw apiError(last);
    }
    async function ensureSession(g) {
      if (S.bearer && S.ar && Date.now() < S.expiresAt - 60000) return null;
      dropSession(true);
      return login(g);
    }
    async function openMeta(g) {
      const doc = await keysDoc(S.arId); alive(g);
      let meta = await C.openAdmin(S.ar, S.arId, doc.admin); alive(g);
      if (meta.codes.teacher !== S.code) {
        const remote = await keysDoc(S.arId, true); alive(g);
        meta = await C.openAdmin(S.ar, S.arId, remote.admin); alive(g);
      }
      S.meta = meta;
    }

    async function load() {
      const g = S.gen;
      S.phase = "loading"; S.note = "불러오는 중…"; notify();
      try {
        const got = await ensureSession(g);
        await openMeta(g);
        S.phase = "ready";
        S.note = got && got.reconciled === "committed" ? "진행 중이던 변경을 원격과 맞춰 확정했습니다." : "";
      } catch (e) {
        if (isAbort(e)) return;
        S.phase = "error"; S.note = "통합과학2 코드를 불러오지 못했습니다: " + why(e);
      }
      notify();
    }

    // ----- 저장 -----
    const exclusive = (fn) => async (...a) => {
      if (S.busy) throw new Error("통합과학2 작업이 진행 중입니다. 잠시 뒤 다시 눌러 주세요.");
      S.busy = true;
      try { return await fn(...a); } finally { S.busy = false; }
    };

    async function save(vals) {
      const g = S.gen;
      if (S.pending || S.serverPending) throw new Error("진행 중인 변경이 있습니다. 아래 '원격 확인' 또는 '변경 취소'로 먼저 정리해 주세요.");
      let ref = "dry", tree = null, keysF, rv, cur;
      // 저장소 금고의 교사 코드나 keys.json의 AR이 지금 세션과 다르면(다른 곳에서 바뀜) 한 번 새로 로그인해 맞춘다.
      for (let round = 0; ; round++) {
        await ensureSession(g);
        if (!o.dry) {
          ref = (await ghJson("GET", "/git/ref/heads/main")).object.sha; alive(g);
          tree = (await ghJson("GET", "/git/commits/" + ref)).tree.sha; alive(g);
        }
        keysF = await readAt(KEYS, ref); alive(g);
        const vaultF = await readAt(VAULT, ref); alive(g);
        rv = JSON.parse(vaultF.text);
        if (rv.pub !== o.vaultPub()) throw new Error("저장소의 금고가 바뀌었습니다. 잠갔다가 다시 열어 주세요.");
        const vi = rv.items && rv.items[o.id];
        if (!vi || vi.kind !== "ig2" || vi.path !== "ig2/") throw new Error("금고의 통합과학2 항목이 바뀌었습니다. 잠갔다가 다시 열어 주세요.");
        cur = await o.readSecret(rv); alive(g);
        const doc = JSON.parse(keysF.text);
        if (!C.isV2(doc)) throw new Error("저장소의 통합과학2 keys.json이 새 관리 방식이 아닙니다.");
        if (cur.teacherCode === S.code && doc.arId === S.arId) break;
        if (round) throw new Error("저장소와 서버의 통합과학2 상태가 맞지 않습니다. 잠갔다가 다시 열어 주세요.");
        S.code = cur.teacherCode; dropSession(true);
      }
      // 고정한 커밋의 keys.json이 기준이다(화면의 코드가 늦었어도 그 위에 바꾼다).
      const old = await C.openAdmin(S.ar, S.arId, JSON.parse(keysF.text).admin); alive(g);
      const meta = { codes: vals, keys: old.keys };
      if (EDS.every((ed) => meta.codes[ed] === old.codes[ed])) throw new Error("바뀐 코드가 없습니다.");
      const bad = C.checkCodes(meta.codes); if (bad) throw new Error(bad);
      const changes = EDS.filter((ed) => meta.codes[ed] !== old.codes[ed]).map((ed) => ({ ed, oldCode: old.codes[ed], newCode: meta.codes[ed] }));
      const cand = await C.buildCandidate(keysF.text, { meta, ar: S.ar, arId: S.arId, changes }); alive(g);
      await C.selfCheck(cand.doc, meta, S.ar, S.arId); alive(g);
      const body = { pendingId: hex(16), baseSha: keysF.sha, baseHash: await C.sha256Hex(keysF.bytes), ...(await C.hashesOf(cand)), arId: S.arId, changedSlots: cand.changedSlots };
      const teacherChanged = meta.codes.teacher !== old.codes.teacher;
      const files = { [KEYS]: cand.text };
      let secret = cur;
      if (teacherChanged) {
        body.auth = { saltA: S.params.saltA, iter: S.params.iter, authKey: await C.authKeyOf(meta.codes.teacher, S.params.saltA, S.params.iter) };
        secret = { ...cur, teacherCode: meta.codes.teacher };
        const { updated, epk, blob, ...pub } = rv.items[o.id];
        await V.putItem(rv, o.id, pub, secret);
        files[VAULT] = vaultText(rv);
      }
      alive(g);
      const message = "통합과학2: 접속 코드 변경(접속 코드 관리 화면)";
      if (o.dry) {
        window.__dry = { files, message, ig2: { baseRef: ref, prepare: { ...body, auth: body.auth && { ...body.auth, authKey: "(생략)" } } } };
        return;
      }

      const local = { pendingId: body.pendingId, candidateHash: body.candidateHash, meta, teacherChanged, code: meta.codes.teacher, vault: rv, secret };
      let prep;
      try { prep = await api("/prepare", body, S.bearer); }
      catch (e) {
        // 서버가 받았는지 모르면 pending으로 두고 서버 /abort(원격이 아직 기준 그대로인지 서버가 확인)로 정리한다.
        if (isAbort(e)) throw e;
        S.pending = local; notify();
        return settleRejected(g, "서버에 변경을 등록했는지 확인하지 못했습니다.");
      }
      alive(g);
      if (!prep.ok) { if (prep.status === 401) dropSession(false); throw apiError(prep); }
      if (prep.data.status === "superseded") { await load(); throw new Error("다른 곳의 변경이 먼저 확정되었습니다. 새로 불러왔으니 다시 저장해 주세요."); }
      S.pending = { ...local, kind: prep.data.kind }; notify();
      if (prep.data.leaseUntil - Date.now() < 120000) return settleRejected(g, "서버 시간이 부족합니다.");

      // 고정한 커밋 위에 한 커밋. PATCH는 force 없이(fast-forward만): 그 사이 main이 움직였으면 거절되고 다른 커밋은 그대로다.
      let outcome = "rejected", reason = "";
      try {
        const t = await ghJson("POST", "/git/trees", { base_tree: tree, tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })) }); alive(g);
        const c = await ghJson("POST", "/git/commits", { message, tree: t.sha, parents: [ref] }); alive(g);
        outcome = "unknown";
        const r = await gh("PATCH", "/git/refs/heads/main", { sha: c.sha, force: false });
        outcome = r.ok ? "applied" : [401, 403, 404, 409, 422].includes(r.status) ? "rejected" : "unknown";
        if (!r.ok) reason = ghWhy(r.status);
      } catch (e) {
        if (isAbort(e)) throw e;
        if (outcome === "rejected") reason = why(e);
      }
      alive(g);
      if (outcome === "rejected") return settleRejected(g, reason);
      return commitLoop(g, body.pendingId, outcome === "applied" ? 4 : 2);
    }

    // main이 확실히 안 바뀐 경우: 서버 /abort. 원격이 이미 이 변경과 같으면 서버가 확정으로 돌려준다.
    async function settleRejected(g, reason) {
      let ab = null;
      try { ab = await api("/abort", { pendingId: S.pending.pendingId }, S.bearer); } catch (e) { if (isAbort(e)) throw e; }
      alive(g);
      if (ab && ab.ok && (ab.data.status === "committed" || ab.data.status === "superseded")) return afterCommit(ab.data, g);
      if (ab && ab.ok) { S.pending = null; notify(); throw new Error(reason + " 변경은 취소했습니다. 다시 저장해 주세요."); }
      notify();
      throw new Error(reason + " 서버의 변경 취소를 확인하지 못했습니다. 아래 '원격 확인' 또는 '변경 취소'를 눌러 주세요.");
    }

    // 원격 확인은 서버가 한다. 아직 반영 전이면 잠깐 기다렸다 다시, 그래도 안 되면 pending을 두고 '원격 확인' 버튼으로 다시.
    async function commitLoop(g, pendingId, tries) {
      for (let i = 0; i < tries; i++) {
        let r;
        try { r = await api("/commit", { pendingId }, S.bearer); } catch (e) { if (isAbort(e)) throw e; break; }
        alive(g);
        if (r.ok) return afterCommit(r.data, g);
        const code = r.data && r.data.code;
        if (code === "remote_not_updated" && i < tries - 1) { await sleep(4000); alive(g); continue; }
        if (r.status === 401) {
          // 세션이 끝났거나(만료·교사 코드 확정으로 정리) 서버가 이미 정리함: 다시 로그인해 서버 상태로 판단한다.
          dropSession(false);
          const got = await login(g);
          if (S.serverPending && S.serverPending.pendingId === pendingId && i < tries - 1) continue;
          if (!S.serverPending || S.serverPending.pendingId !== pendingId) return settleGone(g, got);
        }
        if (r.status >= 500) break;
        notify();
        throw apiError(r);
      }
      notify();
      throw new Error("GitHub에는 올렸을 수 있지만 서버 확정을 아직 확인하지 못했습니다. 잠시 뒤 아래 '원격 확인'을 눌러 주세요.");
    }

    // 서버에 이 pending이 더 없을 때: 원격 keys.json이 후보와 같으면 확정된 것, 아니면 정리된 것.
    async function settleGone(g, got) {
      const p = S.pending;
      if (!p) { await openMeta(g); S.phase = "ready"; notify(); return; }
      let committed = got && got.code === p.code && p.teacherChanged;
      if (!committed) {
        const f = o.dry ? null : await readAt(KEYS, "main"); alive(g);
        committed = !!f && (await C.sha256Hex(f.bytes)) === p.candidateHash;
      }
      if (committed) return afterCommit({}, g);
      S.pending = null; notify();
      throw new Error("변경이 확정되지 않고 정리되었습니다. 다시 저장해 주세요.");
    }

    async function afterCommit(data, g) {
      if (data.status === "superseded") { S.pending = null; S.serverPending = null; await load(); throw new Error("다른 곳의 변경이 먼저 확정되었습니다. 새로 불러왔으니 다시 확인해 주세요."); }
      const p = S.pending;
      S.pending = null; S.serverPending = null; S.phase = "ready"; S.note = "";
      if (p) {
        S.meta = p.meta;
        if (p.teacherChanged) { S.code = p.code; o.onVault(p.vault, p.secret); }
      }
      if (data.bearer) {
        clearTimeout(S.timer);
        S.bearer = data.bearer; S.expiresAt = data.expiresAt;
        S.timer = setTimeout(() => dropSession(false), Math.max(0, data.expiresAt - Date.now()));
      } else if (p && p.teacherChanged) {
        dropSession(true);
        try { await login(g); } catch (e) { if (isAbort(e)) throw e; S.note = "확정했지만 새 교사 코드로 다시 로그인하지 못했습니다: " + why(e); }
      }
      if (!p) { try { await openMeta(g); } catch (e) { if (isAbort(e)) throw e; S.note = "확정했지만 코드를 다시 읽지 못했습니다: " + why(e); } }
      notify();
    }

    async function reconcile() {
      const g = S.gen;
      if (!S.pending && !S.serverPending) return;
      // 새로 로그인했으면 그 세션이 알려 준 서버 pending으로 판단한다(세션이 이어지면 /commit이 판단).
      const got = await ensureSession(g);
      if (got && S.pending && (!S.serverPending || S.serverPending.pendingId !== S.pending.pendingId)) return settleGone(g, got);
      const sp = S.pending || S.serverPending;
      if (!sp) return load();
      return commitLoop(g, sp.pendingId, 2);
    }

    async function abort() {
      const g = S.gen;
      if (!S.pending && !S.serverPending) return;
      const got = await ensureSession(g);
      if (got && S.pending && (!S.serverPending || S.serverPending.pendingId !== S.pending.pendingId)) return settleGone(g, got);
      const sp = S.pending || S.serverPending;
      if (!sp) return load();
      const r = await api("/abort", { pendingId: sp.pendingId }, S.bearer); alive(g);
      if (!r.ok) { notify(); throw new Error(((r.data && r.data.error) || "변경을 취소하지 못했습니다 (HTTP " + r.status + ")") + (r.data && /remote_(diverged|invalid)/.test(r.data.code || "") ? " 원격이 예상과 달라 통합과학2 단독 관리 화면에서 정리해야 합니다." : "")); }
      if (r.data.status === "committed" || r.data.status === "superseded") return afterCommit(r.data, g);
      S.pending = null; S.serverPending = null; S.note = "진행 중이던 변경을 취소했습니다."; notify();
    }

    function close() {
      if (S.closed) return;
      S.closed = true; S.gen++; S.ctl.abort();
      dropSession(true);
      Object.assign(S, { meta: null, pending: null, serverPending: null, code: null, params: null });
    }

    const view = () => ({ phase: S.phase, note: S.note, codes: S.meta && S.meta.codes, pending: !!(S.pending || S.serverPending) });

    if (!C || !V) { S.phase = "error"; S.note = "통합과학2 관리 스크립트를 불러오지 못했습니다. 새로고침해 주세요."; }
    else queueMicrotask(() => { if (!S.closed) load(); });
    return { view, close, save: exclusive(save), reconcile: exclusive(reconcile), abort: exclusive(abort), reload: exclusive(load) };
  }

  globalThis.EscIG2 = Object.freeze({ start });
})();
