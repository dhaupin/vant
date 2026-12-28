#!/usr/bin/env python3
"""
VANT Brain Loader Example - Python version

This template shows how to load VANT brain files in Python.
Copy it and remove .example to use it.

Usage:
    python3 load.example.py
    python3 load.example.py vant
    python3 load.example.py models/private/mybrain
"""

import json
import os
import sys
from pathlib import Path

# Configuration
MODELS_DIR = "models"


def resolve_brain_dir(target=None):
    """Resolve a brain name or path under models/."""
    if not target:
        return Path(MODELS_DIR) / "public" / "vant"
    candidate = Path(target)
    if candidate.is_dir():
        return candidate
    if os.sep in target or "/" in target:
        return candidate
    return Path(MODELS_DIR) / "public" / target


def load_brain(target=None):
    """Load top-level brain files from a brain directory."""
    brain_dir = resolve_brain_dir(target)
    if not brain_dir.is_dir():
        raise FileNotFoundError(f"Brain not found: {brain_dir}")

    files = {}
    for f in sorted(brain_dir.iterdir()):
        if not f.is_file() or f.name.startswith("."):
            continue
        if f.suffix == ".json":
            with f.open(encoding="utf-8") as handle:
                files[f.stem] = json.load(handle)
        else:
            files[f.stem] = f.read_text(encoding="utf-8")
    return files


def trim_lines(text, max_lines):
    """Keep at most max_lines lines from a text file."""
    if not isinstance(text, str):
        return text
    return "\n".join(text.splitlines()[:max_lines])


def format_context(files, max_lines=100):
    """Format brain files as context, marking any clipped file."""
    context = []
    for name, heading in (
        ("identity", "IDENTITY"),
        ("goals", "GOALS"),
        ("lessons", "LESSONS"),
        ("preferences", "PREFERENCES"),
        ("errors", "ERRORS"),
    ):
        if name not in files:
            continue
        text = files[name]
        lines = text.splitlines() if isinstance(text, str) else []
        context.append(f"=== {heading} ===")
        context.append(trim_lines(text, max_lines))
        if len(lines) > max_lines:
            context.append(f"[truncated after {max_lines} lines; full file: {name}.md]")

    if "meta" in files:
        context.append("=== META ===")
        context.append(json.dumps(files["meta"], indent=2, ensure_ascii=False))

    return "\n".join(context)


def main():
    target = sys.argv[1] if len(sys.argv) > 1 else None
    try:
        files = load_brain(target)
        print(f"Loaded {len(files)} files from {target or 'vant'}")
        context = format_context(files)
        if context:
            print(context)
    except (FileNotFoundError, json.JSONDecodeError) as e:
        print(f"Error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
