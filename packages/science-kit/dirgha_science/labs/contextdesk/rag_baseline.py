"""Deterministic BM25 baseline for contrast only.

The Savant path never imports this module. It exists to measure what top-k
retrieval misses when contradictions need both sides in context.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Sequence

from rank_bm25 import BM25Okapi

from .citations import CorpusRecord

DEFAULT_CHUNK_SIZE = 512
DEFAULT_OVERLAP = 64
DEFAULT_TOP_K = 16


@dataclass(frozen=True)
class Chunk:
    chunk_id: str
    paper_id: str
    record_id: str
    section: str
    text: str
    start_token: int


def chunk_text(
    text: str,
    *,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    overlap: int = DEFAULT_OVERLAP,
) -> list[tuple[int, str]]:
    """Split text into overlapping token windows: (start_token, chunk_text)."""

    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if overlap < 0 or overlap >= chunk_size:
        raise ValueError("overlap must be >= 0 and < chunk_size")
    tokens = text.split()
    if not tokens:
        return []
    if len(tokens) <= chunk_size:
        return [(0, " ".join(tokens))]
    step = chunk_size - overlap
    windows: list[tuple[int, str]] = []
    start = 0
    while start < len(tokens):
        end = min(start + chunk_size, len(tokens))
        windows.append((start, " ".join(tokens[start:end])))
        if end == len(tokens):
            break
        start += step
    return windows


def chunk_records(
    records: Iterable[CorpusRecord],
    *,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    overlap: int = DEFAULT_OVERLAP,
) -> list[Chunk]:
    """Section-aware chunking, preserving corpus order for determinism."""

    chunks: list[Chunk] = []
    for record in records:
        for start, text in chunk_text(record.text, chunk_size=chunk_size, overlap=overlap):
            chunks.append(
                Chunk(
                    chunk_id=f"{record.record_id}:{start:05d}",
                    paper_id=record.paper_id,
                    record_id=record.record_id,
                    section=record.section,
                    text=text,
                    start_token=start,
                )
            )
    return chunks


def bm25_top_k(
    chunks: Sequence[Chunk],
    query: str,
    *,
    k: int = DEFAULT_TOP_K,
    k1: float = 1.5,
    b: float = 0.75,
) -> list[Chunk]:
    """Rank chunks with BM25. Ties break on (record_id, chunk_id), never on input order."""

    if k <= 0 or not chunks:
        return []
    corpus = [chunk.text.lower().split() for chunk in chunks]
    bm25 = BM25Okapi(corpus, k1=k1, b=b)
    scores = bm25.get_scores(query.lower().split())
    ranked = sorted(
        zip(chunks, scores),
        key=lambda pair: (-float(pair[1]), pair[0].record_id, pair[0].chunk_id),
    )
    return [chunk for chunk, _score in ranked[:k]]
