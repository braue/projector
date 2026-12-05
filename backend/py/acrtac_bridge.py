"""The AcRTAC database bridge: list its projects, export them, and import an
.exp into it. Nothing here talks to an RTAC: the Test pane moves projects to
and from an RTAC over its own JSON API (lib/rtacApi.js) and only hands this
bridge the .exp files on this machine.

The one bridge behind lib/acrtac/pythonClient.js createAcRtacClient — the
tree's "Download from AcRTAC", the RTAC Exporter tool, and every project
picker all come through here. One JSON request on STDIN:

    {"command": "list"}
    {"command": "export", "projects": [...], "format": "xml" | "exp",
     "directory": ..., "projectPassword": null, "flat": false}
    {"command": "import_exp", "file": "C:/.../Station A.exp", "name": "Station A"}

`export` writes each project into `directory` as a folder of XML (or one
.exp file), narrating on stderr; one project failing never stops the rest.
`flat` exports a single project's XML straight into `directory` (the tree's
staging folder) instead of a subfolder named after it.

Prints one JSON document on stdout; errors go to stderr with a non-zero
exit. Session and framing live in acrtac_common.py.
"""

import contextlib
import inspect
import json
import os
import sys
from pathlib import Path

from acrtac_common import run_session, wait_on


def say(line):
    print(line, file=sys.stderr, flush=True)


def cmd_list(cli, _request):
    return {"projects": sorted(p.name for p in cli.listprojects())}


def export_one(cli, name, request, root):
    if request.get("format", "xml") == "xml":
        outdir = root if request.get("flat") else root / name
        outdir.mkdir(parents=True, exist_ok=True)
        wait_on(cli.exportxml(
            directory=os.fspath(outdir),
            name=name,
            project_password=request.get("projectPassword"),
        ))
        return outdir.name
    out = root / f"{name}.exp"
    # the Session quotes the name (selacrtac passes it bare)
    wait_on(cli.exportexp(name=name, file=os.fspath(out), clean=False, verbose=False))
    return out.name


def cmd_export(cli, request):
    projects = request["projects"]
    if request.get("flat") and len(projects) != 1:
        raise ValueError("a flat export takes exactly one project")
    root = Path(request["directory"])
    root.mkdir(parents=True, exist_ok=True)
    results = []
    for n, name in enumerate(projects, 1):
        say(f"… [{n}/{len(projects)}] {name}")
        try:
            output = export_one(cli, name, request, root)
            results.append({"project": name, "success": True, "output": output})
            say(f"✓ {name}")
        except Exception as exc:  # one project's failure is its own
            results.append({"project": name, "success": False, "error": str(exc)})
            say(f"✕ {name}: {exc}")
    return {"results": results}


def free_name(base, taken):
    if base not in taken:
        return base
    n = 1
    while f"{base}_{n}" in taken:
        n += 1
    return f"{base}_{n}"


def import_exp_kwargs(cli, file, name):
    """Map {file, name} onto the installed importexp, whose keyword names
    are not documented here (exportexp takes file= and name=)."""
    params = set()
    try:
        params = set(inspect.signature(cli._cli.importexp).parameters)
    except (TypeError, ValueError, AttributeError):
        pass
    pick = lambda *names: next((n for n in names if n in params), names[0])
    return {pick("file", "path", "filename"): file, pick("name", "project", "project_name"): name}


def cmd_import_exp(cli, request):
    # The Test pane's Read: the RTAC's running project, already downloaded
    # over the RTAC API, into the database — never over a project already
    # there (it lands as Name_1, Name_2, ...).
    file = request["file"]
    if not Path(file).is_file():
        raise RuntimeError(f"no such file: {file}")
    if not hasattr(cli._cli, "importexp"):
        raise RuntimeError("this selacrtac has no importexp")
    before = {p.name for p in cli.listprojects()}
    name = free_name(str(request.get("name") or Path(file).stem), before)
    say(f"… importing {Path(file).name} as {name}")
    wait_on(cli.importexp(**import_exp_kwargs(cli, file, name)))
    if name not in {p.name for p in cli.listprojects()}:
        raise RuntimeError(f"AcRTAC did not import {Path(file).name}")
    say(f"✓ {name}")
    return {"name": name}


def main():
    request = json.load(sys.stdin)
    handler = {
        "list": cmd_list, "export": cmd_export, "import_exp": cmd_import_exp,
    }[request["command"]]

    def run(cli):
        # selacrtac or the CLI may print; keep stdout clean for the JSON result.
        with contextlib.redirect_stdout(sys.stderr):
            return handler(cli, request)
    run_session(run)


if __name__ == "__main__":
    main()
