"""Isolated ORVEXA file-to-JSON extraction worker.

This package must remain strictly isolated from Supabase, databases, and external
network credentials. It accepts a local file path and metadata, and emits
canonical JSON records on stdout.
"""

PIPELINE_VERSION = "2026.12.1"
