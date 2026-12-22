---
name: rag-systems
description: Use when building or improving retrieval-augmented generation (RAG), including document ingestion, chunking, embeddings, vector databases, hybrid search, reranking and grounded answer generation.
---

# RAG Systems

## When to use

- Question answering or assistants over private documents, semantic search, or fixing poor RAG answer quality.

## Procedure

1. Build an evaluation set first: 30-100 real questions with expected source passages and answers. Every later change is measured against it (load `model-evaluation` for the harness).
2. Ingestion: extract clean text with structure (headings, tables, code blocks preserved); store source, section and timestamps as metadata; deduplicate.
3. Chunking: split on structure (headings, paragraphs) with a token target (often 200-800) and small overlap; include the document title and section path in each chunk.
4. Embeddings: choose a model suited to the language and domain; embed queries and documents consistently; record model name and version with the index.
5. Retrieval: hybrid search (BM25 plus vectors) usually beats either alone; filter by metadata (tenant, permissions, recency) before ranking; retrieve generously (top 20-50) then rerank with a cross-encoder to the top 3-8.
6. Generation: instruct the model to answer only from provided context, cite chunk sources, and say when the context is insufficient.
7. Enforce access control at retrieval time; never rely on the prompt for permissions.
8. Measure retrieval (recall@k, MRR) separately from answer quality (faithfulness, correctness) to know which stage to fix.

## Validation

- Retrieval recall@k and answer faithfulness on the eval set meet the agreed targets and do not regress.
- Answers include citations that point at the retrieved chunks.
