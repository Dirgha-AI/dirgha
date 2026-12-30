"""JATS normalisation, identifier dedupe and per-record token caps.

Plain-text sections only: references, tables, figures and supplementary
material are dropped. Nothing here writes paper text to disk.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

CHARS_PER_TOKEN = 4
MAX_FULL_TEXT_TOKENS = 12_000
MAX_ABSTRACT_TOKENS = 500
MAX_TITLE_TOKENS = 200

VALID_SECTIONS = (
    "title",
    "abstract",
    "introduction",
    "methods",
    "results",
    "discussion",
    "conclusion",
    "other",
)

# Ordered: the first match wins, so "Results and discussion" is results.
_SECTION_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("methods", ("method", "material", "design", "participant", "procedure", "statistical", "data source", "measurement")),
    ("results", ("result", "finding", "outcome")),
    ("discussion", ("discuss", "interpretation", "limitation", "strength")),
    ("conclusion", ("conclusion", "summary", "implication")),
    ("introduction", ("introduction", "background", "aim", "objective")),
)

_DROP_TAGS = frozenset(
    {
        "ref-list",
        "ref",
        "table-wrap",
        "table",
        "fig",
        "figure",
        "supplementary-material",
        "fn-group",
        "fn",
        "graphic",
        "inline-graphic",
        "object-id",
    }
)
_PARAGRAPH_TAGS = frozenset({"p", "list", "statement", "disp-quote", "boxed-text"})


class NormaliseError(ValueError):
    """Raised when a JATS document cannot be read safely."""


@dataclass(frozen=True)
class SectionText:
    section: str
    heading: str
    text: str


@dataclass(frozen=True)
class NormalisedArticle:
    title: str
    abstract: str
    sections: tuple[SectionText, ...]
    licence_texts: tuple[str, ...]


@dataclass(frozen=True)
class PaperMetadata:
    source: str
    pmid: str | None
    pmcid: str | None
    doi: str | None
    title: str
    first_authors: tuple[str, ...]
    journal: str | None
    year: str | None
    record_licences: tuple[str, ...]
    has_full_text: bool
    url: str | None

    def identity_keys(self) -> tuple[tuple[str, str], ...]:
        keys: list[tuple[str, str]] = []
        if self.doi:
            keys.append(("doi", self.doi))
        if self.pmcid:
            keys.append(("pmcid", self.pmcid))
        if self.pmid:
            keys.append(("pmid", self.pmid))
        return tuple(keys)


@dataclass(frozen=True)
class CorpusSection:
    section: str
    text: str

    @property
    def est_tokens(self) -> int:
        return estimate_tokens(self.text)


def estimate_tokens(text: str) -> int:
    """Approximate tokens at four characters each. The API usage is the authority."""

    if not text or not text.strip():
        return 0
    return (len(text) + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN


def cap_text(text: str, max_tokens: int, *, chars_per_token: int = CHARS_PER_TOKEN) -> str:
    """Trim to a token cap at a sentence or word boundary, never mid-word if avoidable."""

    if max_tokens <= 0 or not text:
        return ""
    max_chars = max_tokens * chars_per_token
    if len(text) <= max_chars:
        return text
    cut = text[:max_chars]
    for separator in (". ", ".\n", " ", "\n"):
        position = cut.rfind(separator)
        if position >= int(max_chars * 0.6):
            return cut[: position + len(separator)].rstrip()
    return cut.rstrip()


def classify_heading(heading: str) -> str:
    lowered = " ".join(heading.lower().split())
    if not lowered:
        return "other"
    for section, keywords in _SECTION_KEYWORDS:
        if any(keyword in lowered for keyword in keywords):
            return section
    return "other"


def _strip_namespaces(root: ET.Element) -> None:
    for element in root.iter():
        if isinstance(element.tag, str):
            element.tag = element.tag.rsplit("}", 1)[-1]


def _text(element: ET.Element) -> str:
    """Visible text, skipping dropped subtrees but keeping their tails."""

    parts: list[str] = []

    def walk(node: ET.Element) -> None:
        if node.tag in _DROP_TAGS:
            return
        if node.text:
            parts.append(node.text)
        for child in node:
            walk(child)
            if child.tail:
                parts.append(child.tail)

    walk(element)
    return " ".join("".join(parts).split())


def parse_jats(xml: str | bytes) -> NormalisedArticle:
    """JATS XML -> title, abstract, body sections and licence statements."""

    payload = xml.encode("utf-8") if isinstance(xml, str) else xml
    if b"<!ENTITY" in payload:
        raise NormaliseError("XML entity declarations are not accepted")
    text = payload.decode("utf-8", errors="replace")
    text = re.sub(r"<!DOCTYPE[^>]*>", "", text, flags=re.DOTALL)
    text = re.sub(r"<\?xml[^>]*\?>", "", text)
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise NormaliseError(f"invalid JATS XML: {exc}") from exc
    _strip_namespaces(root)

    article_meta = root.find(".//article-meta")
    title = ""
    abstract_parts: list[str] = []
    if article_meta is not None:
        title_element = article_meta.find(".//article-title")
        if title_element is not None:
            title = _text(title_element)
        for abstract in article_meta.findall(".//abstract"):
            abstract_text = _text(abstract)
            if abstract_text:
                abstract_parts.append(abstract_text)

    licence_texts: list[str] = []
    for licence in root.iter("license"):
        for key, value in licence.attrib.items():
            if value and value.strip():
                licence_texts.append(f"{key.rsplit('}', 1)[-1]}: {value.strip()}")
        licence_text = _text(licence)
        if licence_text:
            licence_texts.append(licence_text)

    sections: list[SectionText] = []
    body = root.find("body")
    if body is not None:
        _walk_body(body, sections)

    return NormalisedArticle(
        title=title,
        abstract="\n\n".join(abstract_parts),
        sections=tuple(sections),
        licence_texts=tuple(dict.fromkeys(licence_texts)),
    )


def _walk_body(body: ET.Element, out: list[SectionText]) -> None:
    for child in body:
        if child.tag == "sec":
            _walk_section(child, "other", out)
        elif child.tag in _PARAGRAPH_TAGS:
            body_text = _text(child)
            if body_text:
                out.append(SectionText(section="other", heading="", text=body_text))


def _walk_section(sec: ET.Element, inherited: str, out: list[SectionText]) -> None:
    heading_element = sec.find("title")
    heading = _text(heading_element) if heading_element is not None else ""
    section = classify_heading(heading) if heading else inherited
    paragraphs = [_text(item) for item in sec if item.tag in _PARAGRAPH_TAGS]
    body_text = "\n\n".join(part for part in paragraphs if part)
    if body_text:
        out.append(SectionText(section=section, heading=heading, text=body_text))
    for child in sec:
        if child.tag == "sec":
            _walk_section(child, section, out)


def article_to_sections(
    article: NormalisedArticle,
    *,
    max_full_text_tokens: int = MAX_FULL_TEXT_TOKENS,
    max_abstract_tokens: int = MAX_ABSTRACT_TOKENS,
    max_title_tokens: int = MAX_TITLE_TOKENS,
) -> tuple[CorpusSection, ...]:
    """Flatten an article into capped, citation-sized sections."""

    sections: list[CorpusSection] = []
    title = cap_text(article.title, max_title_tokens)
    if title:
        sections.append(CorpusSection("title", title))
    abstract = cap_text(article.abstract, max_abstract_tokens)
    if abstract:
        sections.append(CorpusSection("abstract", abstract))

    remaining = max_full_text_tokens
    for section in article.sections:
        if remaining <= 0:
            break
        text = cap_text(section.text, remaining)
        if not text:
            continue
        sections.append(CorpusSection(section.section, text))
        remaining -= estimate_tokens(text)
    return tuple(sections)


def normalise_doi(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip().lower()
    for prefix in ("https://doi.org/", "http://doi.org/", "doi:", "dx.doi.org/"):
        if text.startswith(prefix):
            text = text[len(prefix) :]
    return text or None


def normalise_pmcid(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip().upper()
    if not text:
        return None
    if text.isdigit():
        return f"PMC{text}"
    return text if text.startswith("PMC") else f"PMC{text}"


def normalise_pmid(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _first_string(record: Mapping[str, Any], *keys: str) -> str | None:
    for key in keys:
        value = record.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def extract_record_licences(record: Mapping[str, Any]) -> tuple[str, ...]:
    """Every licence-ish string the search metadata carries, de-duplicated."""

    values: list[str] = []
    for key in ("license", "licence", "licenseType"):
        value = record.get(key)
        if isinstance(value, str) and value.strip():
            values.append(value.strip())
    full_text_list = record.get("fullTextUrlList") or {}
    if isinstance(full_text_list, Mapping):
        urls = full_text_list.get("fullTextUrl") or []
        if isinstance(urls, list):
            for item in urls:
                if not isinstance(item, Mapping):
                    continue
                for key in ("license", "licence"):
                    value = item.get(key)
                    if isinstance(value, str) and value.strip():
                        values.append(value.strip())
    return tuple(dict.fromkeys(values))


def metadata_from_search_record(record: Mapping[str, Any]) -> PaperMetadata:
    pmcid = normalise_pmcid(record.get("pmcid"))
    pmid = normalise_pmid(record.get("pmid"))
    doi = normalise_doi(record.get("doi"))
    source = str(record.get("source") or ("PMC" if pmcid else "MED")).upper()

    authors: list[str] = []
    author_list = record.get("authorList") or {}
    if isinstance(author_list, Mapping):
        for author in author_list.get("author") or []:
            if not isinstance(author, Mapping):
                continue
            name = author.get("fullName") or " ".join(
                part
                for part in (author.get("lastName"), author.get("initials"))
                if part
            )
            if name:
                authors.append(str(name).strip())
    if not authors:
        author_string = record.get("authorString")
        if isinstance(author_string, str):
            authors = [part.strip() for part in author_string.split(",") if part.strip()]
    first_authors = tuple(authors[:3])
    if len(authors) > 3:
        first_authors = (*first_authors, "et al.")

    journal_info = record.get("journalInfo") or {}
    journal = None
    if isinstance(journal_info, Mapping):
        journal_block = journal_info.get("journal") or {}
        if isinstance(journal_block, Mapping):
            journal = journal_block.get("title")
    journal = journal or _first_string(record, "journalTitle", "bookOrReportDetails")
    year = _first_string(record, "pubYear")
    if year is None and isinstance(journal_info, Mapping):
        year_value = journal_info.get("yearOfPublication")
        year = str(year_value) if year_value is not None else None

    identifier = record.get("id")
    url = (
        f"https://europepmc.org/article/{source}/{identifier}"
        if identifier is not None
        else None
    )
    return PaperMetadata(
        source=source,
        pmid=pmid,
        pmcid=pmcid,
        doi=doi,
        title=str(record.get("title") or ""),
        first_authors=first_authors,
        journal=str(journal) if journal else None,
        year=year,
        record_licences=extract_record_licences(record),
        has_full_text=pmcid is not None,
        url=url,
    )


def paper_id_for(metadata: PaperMetadata) -> str:
    if metadata.pmcid:
        return metadata.pmcid
    if metadata.pmid:
        return f"PMID:{metadata.pmid}"
    if metadata.doi:
        return f"DOI:{metadata.doi}"
    raise NormaliseError("record has no PMCID, PMID or DOI; it cannot be cited")


def dedupe_records(records: Sequence[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    """Dedupe by DOI, then PMCID, then PMID; prefer the PMC full-text record.

    A union-find over identifier keys means A(DOI) and C(PMID) merge when B
    carries both. Order follows the first appearance of each group.
    """

    if not records:
        return []
    metadata = [metadata_from_search_record(record) for record in records]
    parent: dict[tuple[str, str], tuple[str, str]] = {}

    def find(key: tuple[str, str]) -> tuple[str, str]:
        parent.setdefault(key, key)
        while parent[key] != key:
            parent[key] = parent[parent[key]]
            key = parent[key]
        return key

    def union(left: tuple[str, str], right: tuple[str, str]) -> None:
        left_root, right_root = find(left), find(right)
        if left_root != right_root:
            parent[right_root] = left_root

    for meta in metadata:
        keys = meta.identity_keys()
        for key in keys:
            find(key)
        for key in keys[1:]:
            union(keys[0], key)

    # Group only after every union: an earlier root may have been merged later.
    groups: dict[tuple[str, str], list[int]] = {}
    for index, meta in enumerate(metadata):
        keys = meta.identity_keys()
        if not keys:
            # No identifiers: keep it, keyed by its own position.
            groups[("row", str(index))] = [index]
            continue
        groups.setdefault(find(keys[0]), []).append(index)

    def preference(index: int) -> tuple[int, int, int, int]:
        meta = metadata[index]
        return (
            1 if meta.has_full_text else 0,
            len(meta.identity_keys()),
            1 if meta.source == "PMC" else 0,
            -index,
        )

    chosen: list[tuple[int, int]] = []
    for indices in groups.values():
        best = max(indices, key=preference)
        chosen.append((min(indices), best))
    chosen.sort(key=lambda pair: pair[0])
    return [records[best] for _first, best in chosen]
