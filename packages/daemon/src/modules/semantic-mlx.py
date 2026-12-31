"""Pinned local Apple Silicon MLX Jina retrieval worker for Keelbay.

Reuses RAQS's verified Hybrid+ MLX local stack without maintaining a second model stack:
- Embedding: jinaai/jina-embeddings-v5-text-small-retrieval-mlx (32K, 1024-dim)
- Reranker:  jinaai/jina-reranker-v3.5-mlx (32K listwise)

Strict offline & privacy invariants:
- Never downloads from network; reads only pinned local cache files verified by SHA-256.
- Never persists query text, document text, embeddings, or corpus statistics across requests.
- Enforces Apple Silicon Metal and MLX free-cache limit (256 MiB).
"""
from __future__ import annotations

import argparse
from collections import OrderedDict
import hashlib
import importlib.metadata
import importlib.util
import json
import os
import sys
from pathlib import Path

EMBEDDING = "jinaai/jina-embeddings-v5-text-small-retrieval-mlx"
RERANKER = "jinaai/jina-reranker-v3.5-mlx"
MAX_TOKENS = 32768
FREE_CACHE_BYTES = 256 * 1024**2
DOC_EMBED_LRU_MAX = 2048
EMBED_BATCH_SIZE = 16
VECTOR_FLOOR = 0.30
RERANK_FLOOR = 0.10
RUNTIME = {"mlx": "0.32.4", "mlx-lm": "0.32.2", "tokenizers": "0.23.3", "numpy": "2.5.4"}
RUNTIME_MIN = {
    "mlx": (0, 32, 0),
    "mlx-lm": (0, 32, 0),
    "tokenizers": (0, 21, 0),
    "numpy": (2, 0, 0),
}
ARTIFACTS = {
    EMBEDDING: {
        "revision": "781222631dc5a740773506791637e47a65f3157c",
        "files": {
            "config.json": "90710e6be40956c280d9c7ebdfec68ae91415c5a5ee74cd85b7095371b49cae9",
            "model.py": "798cb2e591e41d2453cb537a183a3bb8059e9ec86a7dee4f11f7f334e2e43ad3",
            "model.safetensors": "eb0638a5ecbc0277d4d96d3baf609770dc78bf5fd2c5b69587d24bb7c6c9fdd1",
            "tokenizer.json": "aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4",
        },
    },
    RERANKER: {
        "revision": "3dd4ac901ccdcac85abe3815df0a0aaaf44e4a21",
        "files": {
            "config.json": "3e8362dcce1b8430cded32557693fbb2592a86f1b01c6ae5590635985d0f7ad9",
            "modeling.py": "c231d403c8a2d116a86e2326d2c70582c83358efb45397b7c88600f1a646d18d",
            "rerank.py": "1482505569fc4c65a065ba7fe43d44775c75f5aa8d3feed52395e2585e4a84ba",
            "model.safetensors": "e85a0c28ef5061f301ef3a80bd681436c62511c012e0c3f21df3b8d6d9f34724",
            "model.safetensors.index.json": "90681e31419773af1b89d8597c1f4f5153f092fec6e55d09ac268e62462a008e",
            "projector.safetensors": "b14c3d97315ca33490e630218c821640f183180fd971c5c3242f5b81aadcedf9",
            "tokenizer.json": "4e95945ab0cef486709f760b81efcc7a6e75747f9165d13ead29159737455803",
        },
    },
}
REVISION = (
    f"jina-mlx@{ARTIFACTS[EMBEDDING]['revision'][:8]}+{ARTIFACTS[RERANKER]['revision'][:8]};"
    f"max{MAX_TOKENS};cache{FREE_CACHE_BYTES // 1024**2}MiB"
)


class UnavailableError(RuntimeError):
    """Local MLX runtime or pinned model cache is missing or invalid."""


def _parse_semver(version_str: str) -> tuple[int, int, int] | None:
    parts = []
    for seg in version_str.split("."):
        digits = ""
        for ch in seg:
            if ch.isdigit():
                digits += ch
            else:
                break
        if not digits:
            break
        parts.append(int(digits))
        if len(parts) == 3:
            break
    if len(parts) < 2:
        return None
    while len(parts) < 3:
        parts.append(0)
    return (parts[0], parts[1], parts[2])


def _version_compatible(name: str, actual: str) -> bool:
    if os.environ.get("KEELBAY_MLX_RELAX_DEPS") == "1":
        return True
    parsed = _parse_semver(actual)
    min_ver = RUNTIME_MIN.get(name)
    if parsed is None or min_ver is None:
        return actual == RUNTIME.get(name)
    if parsed < min_ver:
        return False
    # For >= 1.x packages keep same major; for 0.x packages keep same major.minor unless relaxed.
    if min_ver[0] >= 1:
        return parsed[0] == min_ver[0]
    return parsed[0] == min_ver[0] and parsed[1] >= min_ver[1] and parsed[1] <= min_ver[1] + 2


def _verify_runtime():
    for name, expected in RUNTIME.items():
        try:
            actual = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError as exc:
            raise UnavailableError(f"missing_dependency:{name}") from exc
        if not _version_compatible(name, actual):
            raise UnavailableError(f"dependency_version_mismatch:{name}:{actual}!={expected}")


def _metal():
    try:
        import mlx.core as mx
    except Exception as exc:
        raise UnavailableError(f"mlx_import_failed:{exc}") from exc
    if not mx.metal.is_available():
        raise UnavailableError("metal_unavailable")
    mx.set_cache_limit(FREE_CACHE_BYTES)
    return mx


def _artifact(model: str, cache_dir: Path) -> Path:
    _verify_runtime()
    spec = ARTIFACTS[model]
    root = cache_dir.expanduser() / "jina" / model.split("/")[-1] / spec["revision"]
    if not root.is_dir():
        raise UnavailableError(f"missing_model_cache:{model}")
    for name, expected in spec["files"].items():
        path = root / name
        if not path.is_file():
            raise UnavailableError(f"missing_model_file:{model}/{name}")
        with path.open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual != expected:
            raise UnavailableError(f"pinned_artifact_mismatch:{model}/{name}")
    return root


def _module(path: Path, name: str):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise UnavailableError(f"invalid_vendor_module:{path.name}")
    loaded = importlib.util.module_from_spec(spec)
    sys.modules[name] = loaded
    try:
        spec.loader.exec_module(loaded)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return loaded


class LocalEmbedding:
    def __init__(self, cache_dir: Path):
        import numpy as np
        from tokenizers import Tokenizer

        self.np = np
        mx = _metal()
        root = _artifact(EMBEDDING, cache_dir)
        vendor = _module(root / "model.py", "_keelbay_jina_text_" + ARTIFACTS[EMBEDDING]["revision"])
        self.model = vendor.JinaEmbeddingModel(json.loads((root / "config.json").read_text()))
        self.model.load_weights(list(mx.load(str(root / "model.safetensors")).items()))
        self.model.eval()
        mx.eval(self.model.parameters())
        self.tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
        self.tokenizer.no_truncation()
        self.tokenizer.no_padding()
        # Pure in-process RAM LRU cache for document embeddings ONLY (never persisted to disk,
        # never caches queries, wiped immediately on `clear_cache` upon revocation / policy_epoch change).
        self._doc_cache: OrderedDict[str, object] = OrderedDict()

    def clear_cache(self) -> int:
        cleared = len(self._doc_cache)
        self._doc_cache.clear()
        return cleared

    def _embed(self, texts: list[str], task: str):
        mx = _metal()
        np = self.np
        is_doc = task == "retrieval.passage"
        prefix = "Query: " if task == "retrieval.query" else "Document: "
        vectors: list[object | None] = [None] * len(texts)
        pending: list[tuple[int, str, str | None]] = []
        for idx, text in enumerate(texts):
            cache_key = None
            if is_doc:
                cache_key = hashlib.sha256((prefix + text).encode("utf-8")).hexdigest()
                cached = self._doc_cache.get(cache_key)
                if cached is not None:
                    self._doc_cache.move_to_end(cache_key)
                    vectors[idx] = cached
                    continue
            length = len(self.tokenizer.encode(prefix + text).ids)
            if length > MAX_TOKENS:
                raise UnavailableError(f"embedding_input_exceeds_max_tokens:{length}")
            pending.append((idx, text, cache_key))

        # Mini-batch uncached inputs to avoid per-document Metal launch overhead.
        for start in range(0, len(pending), EMBED_BATCH_SIZE):
            chunk = pending[start : start + EMBED_BATCH_SIZE]
            batch_texts = [t for _, t, _ in chunk]
            value = self.model.encode(batch_texts, self.tokenizer, task_type=task, max_length=MAX_TOKENS)
            mx.eval(value)
            arr = np.array(value.astype(mx.float32))
            if arr.shape != (len(chunk), 1024) or not np.isfinite(arr).all():
                raise UnavailableError("invalid_embedding_vector")
            for row_i, (orig_idx, _, cache_key) in enumerate(chunk):
                vec = arr[row_i]
                if not np.isclose(np.linalg.norm(vec), 1, atol=0.02):
                    raise UnavailableError("invalid_embedding_vector")
                if is_doc and cache_key is not None:
                    self._doc_cache[cache_key] = vec
                    self._doc_cache.move_to_end(cache_key)
                    if len(self._doc_cache) > DOC_EMBED_LRU_MAX:
                        self._doc_cache.popitem(last=False)
                vectors[orig_idx] = vec
        return vectors

    def score_many(self, queries: list[str], documents: list[str]) -> list[list[float]]:
        if not queries or not documents:
            return [[] for _ in queries]
        np = self.np
        qvecs = np.vstack(self._embed(queries, "retrieval.query"))
        dvecs = np.vstack(self._embed(documents, "retrieval.passage"))
        return (qvecs @ dvecs.T).tolist()

    def score_one(self, query: str, documents: list[str], floor: float | None = VECTOR_FLOOR) -> list[float]:
        if not documents:
            return []
        raw = self.score_many([query], documents)[0]
        if floor is None:
            return [float(x) for x in raw]
        return [max(0.0, float(x) - floor) for x in raw]


def _ordered_scores(result, count: int) -> list[float]:
    import numpy as np

    if len(result) != count:
        raise UnavailableError("incomplete_reranker_output")
    scores: list[float | None] = [None] * count
    for item in result:
        index, score = item["index"], item["relevance_score"]
        if type(index) is not int or not 0 <= index < count or scores[index] is not None or not np.isfinite(score):
            raise UnavailableError("invalid_reranker_output")
        scores[index] = float(score)
    return [float(x) for x in scores]


class LocalReranker:
    def __init__(self, cache_dir: Path):
        _metal()
        root = _artifact(RERANKER, cache_dir)
        namespace = "_keelbay_jina_reranker_" + ARTIFACTS[RERANKER]["revision"]
        modeling = _module(root / "modeling.py", namespace + "_modeling")
        previous = sys.modules.get("modeling")
        sys.modules["modeling"] = modeling
        try:
            vendor = _module(root / "rerank.py", namespace)
        finally:
            if previous is None:
                sys.modules.pop("modeling", None)
            else:
                sys.modules["modeling"] = previous

        class Joint(vendor.MLXReranker):
            def _make_blocks(self, query, documents):
                tokens = len(self._tokenize_prompt(vendor._format_prompt(query, documents)))
                if tokens > MAX_TOKENS:
                    raise UnavailableError(f"reranker_input_exceeds_max_tokens:{tokens}")
                return query, documents, [documents]

        self.vendor = vendor
        self.model = Joint(model_path=str(root))

    def _fit_single_document(self, query: str, doc: str, budget: int) -> str:
        if len(self.model._tokenize_prompt(self.vendor._format_prompt(query, [doc]))) <= budget:
            return doc
        lo, hi = 0, len(doc)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if len(self.model._tokenize_prompt(self.vendor._format_prompt(query, [doc[:mid]]))) <= budget:
                lo = mid
            else:
                hi = mid - 1
        return doc[: max(1, lo)]

    def _partition_batches(self, query: str, documents: list[str]) -> list[list[tuple[int, str]]]:
        # Leave safety headroom under MAX_TOKENS (32768) for long CJK passages (24x2400 CJK).
        budget = min(24000, MAX_TOKENS - 2048)
        batches: list[list[tuple[int, str]]] = []
        current: list[tuple[int, str]] = []
        for idx, raw_doc in enumerate(documents):
            doc = self._fit_single_document(query, raw_doc, budget)
            candidate_docs = [d for _, d in current] + [doc]
            tokens = len(self.model._tokenize_prompt(self.vendor._format_prompt(query, candidate_docs)))
            if current and tokens > budget:
                batches.append(current)
                current = [(idx, doc)]
            else:
                current.append((idx, doc))
        if current:
            batches.append(current)
        return batches

    def score_one(self, query: str, documents: list[str], floor: float | None = RERANK_FLOOR) -> list[float]:
        if not documents:
            return []
        total_tokens = len(self.model._tokenize_prompt(self.vendor._format_prompt(query, documents)))
        if total_tokens <= MAX_TOKENS - 512:
            raw = _ordered_scores(self.model.rerank(query, documents), len(documents))
        else:
            raw = [0.0] * len(documents)
            for batch in self._partition_batches(query, documents):
                batch_docs = [doc for _, doc in batch]
                batch_scores = _ordered_scores(self.model.rerank(query, batch_docs), len(batch_docs))
                for (orig_idx, _), sc in zip(batch, batch_scores):
                    raw[orig_idx] = sc
        if floor is None:
            return raw
        return [max(0.0, float(x) - floor) for x in raw]


def _serve(cache_dir: Path):
    # Redirect stdout (including C-level / Metal library prints) to stderr so JSONL frames
    # travel strictly on a dedicated duplicated fd matching monotonic request IDs.
    proto_fd = os.dup(1)
    os.dup2(2, 1)
    proto_out = os.fdopen(proto_fd, "w", encoding="utf-8", buffering=1)
    sys.stdout = sys.stderr
    embedder: LocalEmbedding | None = None
    reranker: LocalReranker | None = None
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            req_id = None
            try:
                req = json.loads(line)
                req_id = req.get("id")
                op = req.get("op")
                if op == "health":
                    _artifact(EMBEDDING, cache_dir)
                    _artifact(RERANKER, cache_dir)
                    _metal()
                    resp = {"ok": True, "revision": REVISION}
                elif op == "vectors":
                    if embedder is None:
                        embedder = LocalEmbedding(cache_dir)
                    floor = None if req.get("raw") else req.get("floor", VECTOR_FLOOR)
                    scores = embedder.score_one(req["query"], req["texts"], floor=floor)
                    resp = {"ok": True, "scores": scores}
                elif op == "rerank":
                    if reranker is None:
                        reranker = LocalReranker(cache_dir)
                    floor = None if req.get("raw") else req.get("floor", RERANK_FLOOR)
                    scores = reranker.score_one(req["query"], req["texts"], floor=floor)
                    resp = {"ok": True, "scores": scores}
                elif op == "clear_cache":
                    cleared = embedder.clear_cache() if embedder is not None else 0
                    try:
                        import mlx.core as mx
                        if mx.metal.is_available():
                            mx.clear_cache()
                    except Exception:
                        pass
                    resp = {"ok": True, "scores": [], "cleared": cleared}
                else:
                    resp = {"ok": False, "unavailable": False, "reason": f"unknown_op:{op}"}
            except UnavailableError as exc:
                resp = {"ok": False, "unavailable": True, "reason": str(exc)}
            except Exception as exc:
                resp = {"ok": False, "unavailable": True, "reason": f"runtime_error:{type(exc).__name__}:{exc}"}
            if req_id is not None:
                resp["id"] = req_id
            proto_out.write(json.dumps(resp) + "\n")
            proto_out.flush()
    finally:
        try:
            proto_out.close()
        except Exception:
            pass


def _batch(cache_dir: Path):
    dataset = json.load(sys.stdin)
    queries = dataset["queries"]
    documents = dataset["documents"]
    embedder = LocalEmbedding(cache_dir)
    reranker = LocalReranker(cache_dir)
    vectors = embedder.score_many(queries, documents)
    rerank = [reranker.score_one(q, documents, floor=None) for q in queries]
    print(json.dumps({"revision": REVISION, "vectors": vectors, "rerank": rerank}))


def _health(cache_dir: Path):
    _artifact(EMBEDDING, cache_dir)
    _artifact(RERANKER, cache_dir)
    _metal()
    print(json.dumps({"ok": True, "revision": REVISION}))


def main():
    parser = argparse.ArgumentParser(description="Keelbay local MLX Jina retrieval worker")
    parser.add_argument("--cache-dir", default=os.environ.get("KEELBAY_SEMANTIC_CACHE", "~/.cache/keelbay/semantic"))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--serve", action="store_true")
    mode.add_argument("--batch", action="store_true")
    mode.add_argument("--health", action="store_true")
    args = parser.parse_args()
    cache_dir = Path(args.cache_dir)
    if args.serve:
        _serve(cache_dir)
    elif args.health:
        _health(cache_dir)
    else:
        _batch(cache_dir)


if __name__ == "__main__":
    main()
