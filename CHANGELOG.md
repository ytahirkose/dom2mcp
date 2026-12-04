# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-04

### Added
- Core `AgentBridge` (`dom2mcp`) with native Chrome WebMCP (`navigator.modelContext`) registration and universal non-Chrome fallback registry (`window.__DOM2MCP__`, `listTools`, `callTool`).
- Universal zero-dependency schema adapter (`toJsonSchema`, `validateArgs`) supporting JSON Schema objects, Zod v3/v4 duck-typing, and Standard Schema v1 (`~standard.validate`).
- Output sanitizer (`sanitizeAgentOutput`) with sensitive key redaction, `<script>`/`<style>` stripping, invisible Unicode prompt-injection removal, string truncation, and circular reference safety.
- Human-in-the-loop approval gate (`confirm: "never" | "destructive" | "always"`), timeout, `AbortSignal`, sliding-window rate limiting, live read-only page context (`setContext` / `get_page_context`), and structured audit log.
- React 18/19 bindings (`dom2mcp/react`) with `"use client"` directive: `AgentProvider`, `useAgentBridge`, `useAgentAction`, `useAgentContext`, accessible `<AgentGuard />` modal, and `<AgentXRay />` inspector HUD.
- Full SSR safety (`typeof window !== "undefined"`).
