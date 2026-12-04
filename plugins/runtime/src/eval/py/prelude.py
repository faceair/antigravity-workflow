from __future__ import annotations

# OMP prelude helpers (loaded once into the runner namespace)
if "__omp_prelude_loaded__" not in globals():
    __omp_prelude_loaded__ = True
    from pathlib import Path
    import asyncio, os, json, re, urllib.error, urllib.request
    import asyncio as _omp_asyncio
    from urllib.parse import unquote

    _emit_status = __omp_emit_status  # type: ignore[name-defined]
    _emit_image = __omp_emit_image  # type: ignore[name-defined]

    def env(key: str | None = None, value: str | None = None):
        """Get/set environment variables."""
        if key is None:
            items = dict(sorted(os.environ.items()))
            _emit_status("env", count=len(items), keys=list(items.keys())[:20])
            return items
        if value is not None:
            os.environ[key] = value
            _emit_status("env", key=key, value=value, action="set")
            return value
        val = os.environ.get(key)
        _emit_status("env", key=key, value=val, action="get")
        return val

    _OMP_INTERNAL_URL_RE = re.compile(r"^([a-z][a-z0-9+.-]*)://(.*)$", re.IGNORECASE)

    def _omp_url_roots() -> dict:
        try:
            roots = json.loads(os.environ.get("PI_EVAL_LOCAL_ROOTS") or "{}")
        except (ValueError, TypeError):
            return {}
        return roots if isinstance(roots, dict) else {}

    def _resolve_omp_path(path: str | Path) -> Path:
        if not isinstance(path, str):
            return Path(path)
        match = _OMP_INTERNAL_URL_RE.match(path)
        if not match:
            return Path(path)
        scheme = match.group(1).lower()
        root = _omp_url_roots().get(scheme)
        if not root:
            raise ValueError(f"Protocol paths are not supported by this helper: {path}")
        relative = unquote(match.group(2).replace("\\", "/"))
        root_path = os.path.abspath(root)
        if relative == "":
            return Path(root_path)
        rel_path = Path(relative)
        if rel_path.is_absolute() or ".." in rel_path.parts:
            raise ValueError(f"Unsafe {scheme}:// path (absolute or traversal): {path}")
        resolved = os.path.abspath(os.path.join(root_path, relative))
        if resolved != root_path and not resolved.startswith(root_path + os.sep):
            raise ValueError(f"{scheme}:// path escapes its root: {path}")
        return Path(resolved)

    def read(path: str | Path, offset: int = 1, limit: int | None = None) -> str:
        """Read local file contents. offset/limit are 1-indexed lines."""
        p = _resolve_omp_path(path)
        if p.is_dir():
            raise IsADirectoryError(f"Cannot read directory: {p}")
        data = p.read_text(encoding="utf-8")
        lines = data.splitlines(keepends=True)
        if offset > 1 or limit is not None:
            start = max(0, offset - 1)
            end = start + limit if limit is not None else len(lines)
            lines = lines[start:end]
            data = "".join(lines)
        preview = data[:500]
        _emit_status("read", path=str(p), chars=len(data), preview=preview)
        return data

    def write(path: str | Path, content: str) -> Path:
        """Write local file contents (creating parent directories)."""
        p = _resolve_omp_path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8", newline="")
        _emit_status("write", path=str(p), chars=len(content))
        return p

    __omp_register_sync_helpers(read, write)  # type: ignore[name-defined]

    def _tool_proxy_from_env() -> tuple[str, str, str]:
        base = os.environ.get("PI_TOOL_BRIDGE_URL")
        token = os.environ.get("PI_TOOL_BRIDGE_TOKEN")
        session = os.environ.get("PI_TOOL_BRIDGE_SESSION")
        if not base or not token or not session:
            raise RuntimeError("prelude bridge is unavailable in this kernel")
        return (base.rstrip("/"), token, session)

    _BRIDGE_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def _bridge_call(name: str, args: dict):
        """POST one request to the host loopback bridge and return its `value`."""
        base, token, session = _tool_proxy_from_env()
        _run_id_getter = globals().get("__omp_current_run_id__")
        _run_id = (
            _run_id_getter()
            if callable(_run_id_getter)
            else globals().get("__omp_run_id__")
        )
        if callable(_run_id_getter) and not _run_id:
            raise RuntimeError(
                f"bridge call {name!r} ran outside an executing cell"
            )
        payload = json.dumps(
            {
                "session": session,
                "run": _run_id,
                "name": name,
                "args": args,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{base}/v1/tool",
            data=payload,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
        )
        try:
            with _BRIDGE_OPENER.open(req) as resp:
                body = resp.read()
        except urllib.error.HTTPError as exc:
            body = exc.read()
        try:
            data = json.loads(body)
        except json.JSONDecodeError:
            raise RuntimeError(
                f"bridge call {name!r}: non-JSON response: {body[:200]!r}"
            ) from None
        if not isinstance(data, dict) or not data.get("ok"):
            msg = (data or {}).get("error") if isinstance(data, dict) else None
            raise RuntimeError(msg or f"bridge call {name!r} failed")
        return data.get("value")

    def _surface_bridged_tool_images(value):
        """Emit bridged image blocks and replace raw base64 payloads with a summary."""
        if not isinstance(value, dict):
            return value
        images = value.get("images")
        if not isinstance(images, list) or not images:
            return value
        shown = 0
        for image in images:
            if isinstance(image, dict) and isinstance(image.get("data"), str) and _emit_image(image):
                shown += 1
        if shown == 0:
            return value
        surfaced = {key: item for key, item in value.items() if key != "images"}
        suffix = "" if shown == 1 else "s"
        surfaced["images"] = f"({shown} image{suffix} displayed)"
        return surfaced

    async def _omp_prelude(name: str, parameters=None):
        """Invoke one registered eval prelude capability through the host bridge."""
        value = await _omp_asyncio.to_thread(
            _bridge_call,
            "__prelude__",
            {"name": name, "parameters": parameters},
        )
        return _surface_bridged_tool_images(value)

    __omp_prelude__ = _omp_prelude

    async def __omp_call_tool__(name: str, args: dict):
        """Invoke a host bridge endpoint directly (`__prelude__`)."""
        value = await _omp_asyncio.to_thread(_bridge_call, name, args)
        return _surface_bridged_tool_images(value)

    def log(message):
        _emit_status("log", message=str(message))
        return None

    def phase(title):
        globals()["__omp_current_phase__"] = str(title)
        _emit_status("phase", title=str(title))
        return None
