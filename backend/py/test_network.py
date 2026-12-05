"""The test network: read it as it stands — the SEL-2730M's VLAN table, and
for each bench RTAC its Eth_02 address and running project — or move one
switch port onto a VLAN (the Test page's drag and drop), or add, rename or
delete a VLAN.

One JSON request on STDIN, a scan (read-only) of every switch listed:

    {"switches": ["10.42.44.12"],
     "devices": [{"id": "3555-1", "networkIp": "10.42.44.34", "port": "3", "kind": "rtac"}]}

or a move, which changes only those ports' VLAN (one save) and prints
sel_web.move_ports's result plus the VLAN table as it reads afterwards:

    {"command": "move", "switchIp": "10.42.44.12", "ports": [3, 4], "vid": 16}

or a VLAN added (no ports), renamed, or deleted (its ports go back to VLAN 1),
printing sel_web's add/rename/delete result plus the VLAN table afterwards:

    {"command": "vlan", "switchIp": "10.42.44.12", "op": "add" | "rename" | "delete",
     "vid": 18, "name": "Test"}

or every port's address on one RTAC, or any one port's address and gateway:

    {"command": "interfaces", "networkIp": "10.42.44.34"}
    {"command": "ip", "networkIp": "10.42.44.34", "name": "Eth_03", "ip": "192.168.1.5/24", "gateway": ""}

or a new Eth_02 address for one RTAC, reached at its network IP — always /24,
gateway .1 (sel_web.vlan_host) — printing sel_web.set_interface_ip's result:

    {"command": "eth02", "networkIp": "10.42.44.34", "ip": "172.16.14.10"}

One JSON document on stdout:

    {"switches": [{"ip", "ports": [1, ...], "vlans": [{"vid", "name", "untagged": [..], "tagged": [..]}],
                   "error": null | "..."}],
     "devices": [{"id", "eth02": "A.B.C.D/24" | null, "gateway", "project": {"name", "state"} | null,
                  "error": null | "..."}]}

A device that can't be reached is its own error, never the run's. The
RTACs are read side by side; each is one web login. Device web code is
py/sel_web.py.
"""

import ipaddress
import json
import sys
from concurrent.futures import ThreadPoolExecutor

import sel_web

WEB_USER = WEB_PASSWORD = "SEL"  # RTAC + switch web login (factory default)


def login(thing):
    """(user, password) from a bench row, switch or request; blank = SEL/SEL."""
    thing = thing if isinstance(thing, dict) else {}
    return (str(thing.get("user") or "").strip() or WEB_USER,
            str(thing.get("password") or "").strip() or WEB_PASSWORD)


def vlan_list(web):
    return [{"vid": vid, "name": v["name"],
             "untagged": sel_web.ports_or_empty(v["untagged"]),
             "tagged": sel_web.ports_or_empty(v["tagged"])}
            for vid, v in sorted(sel_web.read_vlans(web).items())]


def read_switch(switch):
    """`switch`: its IP, or {ip, user, password}."""
    ip = switch["ip"] if isinstance(switch, dict) else switch
    try:
        with sel_web.SelWeb(ip, *login(switch), "switch") as web:
            ports = sorted(sel_web.read_switch_ports(web))
            vlans = vlan_list(web)
        return {"ip": ip, "ports": ports, "vlans": vlans, "error": None}
    except Exception as e:  # never the whole scan's failure
        return {"ip": ip, "ports": [], "vlans": [], "error": describe(e)}


def read_rtac(device, ports=("Eth_02",)):
    """One RTAC's row: the addresses of `ports` (the ones its card shows) and
    its project, read separately so a page that reads oddly costs only its
    own field; the first failure is the row's error. A port the RTAC lacks
    is just absent. `eth02` stays for the pages that patch it after a set."""
    out = {"id": device.get("id"), "addresses": {}, "eth02": None, "gateway": None,
           "project": None, "error": None}
    try:
        with sel_web.SelWeb(device["networkIp"], *login(device), "rtac") as web:
            try:
                for name, page in sel_web.find_interfaces(web, list(ports)).items():
                    if page is not None:
                        out["addresses"][name] = {"ip": page.ipv4, "gateway": page.gateway or None}
                eth02 = out["addresses"].get("Eth_02")
                if eth02:
                    out["eth02"], out["gateway"] = eth02["ip"], eth02["gateway"]
            except Exception as e:
                out["error"] = describe(e)
            try:
                now = sel_web.current_project(web)
                out["project"] = now if now.get("name") else None
            except Exception as e:
                out["error"] = out["error"] or describe(e)
    except Exception as e:
        out["error"] = out["error"] or describe(e)
    return out


def describe(exc):
    """A device error for the page: SelWeb's own messages as they are, any
    other failure (a layout this code didn't expect) with its type."""
    return str(exc) if isinstance(exc, sel_web.SelWebError) else f"{type(exc).__name__}: {exc}"


def scan(request):
    rtacs = [d for d in request.get("devices") or [] if isinstance(d, dict)
             and d.get("kind", "rtac") == "rtac" and d.get("networkIp")]
    ips = request["switches"] if "switches" in request else [request["switchIp"]]
    with ThreadPoolExecutor(max_workers=max(1, min(8, len(rtacs) + len(ips)))) as pool:
        switches = [pool.submit(read_switch, ip) for ip in ips]
        ports = [p for p in request.get("cardPorts", ["Eth_02"]) if p != "network"]  # Eth_02 for older callers
        devices = list(pool.map(lambda d: read_rtac(d, ports), rtacs))
    return {"switches": [s.result() for s in switches], "devices": devices}


def move(request):
    """Move the ports (one save), then hand back the switch's whole VLAN table
    as it now reads, so the page updates without logging into every RTAC."""
    with sel_web.SelWeb(request["switchIp"], *login(request), "switch") as web:
        return {**sel_web.move_ports(web, request["ports"], request["vid"]), "vlans": vlan_list(web)}


VLAN_OPS = {
    "add": lambda web, r: sel_web.add_vlan(web, r["vid"], r.get("name")),
    "rename": lambda web, r: sel_web.rename_vlan(web, r["vid"], r.get("name")),
    "delete": lambda web, r: sel_web.delete_vlan(web, r["vid"]),
}


def edit_vlan(request):
    op = VLAN_OPS.get(request.get("op"))
    if not op:
        raise sel_web.SelWebError(f"unknown VLAN operation {request.get('op')!r}")
    with sel_web.SelWeb(request["switchIp"], *login(request), "switch") as web:
        return {**op(web, request), "vlans": vlan_list(web)}


def set_eth02(request):
    try:
        target, gateway = sel_web.vlan_host(request["ip"])
    except ValueError as e:
        raise sel_web.SelWebError(str(e)) from e
    # Eth_02 on the network port's own subnet gives the RTAC two ports on one
    # /24, and the connection this runs over can go either way after.
    if ipaddress.ip_address(request["networkIp"]) in ipaddress.ip_interface(target).network:
        raise sel_web.SelWebError(f"{target} is on the network port's subnet ({request['networkIp']}); "
                                  "Eth_02 needs its own")
    with sel_web.SelWeb(request["networkIp"], *login(request), "rtac") as web:
        return sel_web.set_interface_ip(web, "Eth_02", target, gateway, reached_at=request["networkIp"])


def interfaces(request):
    """Every port's address, read from its settings page."""
    with sel_web.SelWeb(request["networkIp"], *login(request), "rtac") as web:
        return {"interfaces": sel_web.read_interfaces(web)}


def set_ip(request):
    """Any port's address ('A.B.C.D/prefix') and gateway ('' for none), on the
    RTAC reached at networkIp. The port it is reached through is refused
    (set_interface_ip), and so is another port on that port's subnet."""
    name = str(request.get("name") or "").strip()
    if not name:
        raise sel_web.SelWebError("which port?")
    try:
        target = sel_web.ip_mask(request["ip"])
    except ValueError as e:
        raise sel_web.SelWebError(str(e)) from e
    net = ipaddress.ip_interface(target).network
    gateway = str(request.get("gateway") or "").strip()
    if gateway:
        try:
            gw = ipaddress.IPv4Address(gateway)
        except ValueError as e:
            raise sel_web.SelWebError(f"gateway {gateway!r} is not an IPv4 address") from e
        if gw not in net:
            raise sel_web.SelWebError(f"gateway {gateway} is not on {net}")
        if gw == ipaddress.ip_interface(target).ip:
            raise sel_web.SelWebError(f"gateway {gateway} is the port's own address")
    if ipaddress.ip_address(request["networkIp"]) in net:
        raise sel_web.SelWebError(f"{target} is on the network port's subnet ({request['networkIp']}); "
                                  f"{name} needs its own")
    with sel_web.SelWeb(request["networkIp"], *login(request), "rtac") as web:
        return {"name": name, **sel_web.set_interface_ip(web, name, target, gateway,
                                                          reached_at=request["networkIp"])}


def reboot(request):
    """Reboot the RTAC at networkIp through its web page (the JSON API has no
    reboot). Returns once the RTAC has taken the request; it is the caller's
    job to wait for it to come back."""
    with sel_web.SelWeb(request["networkIp"], *login(request), "rtac") as web:
        sel_web.reboot_device(web)
    return {"rebooting": True}


COMMANDS = {"move": move, "vlan": edit_vlan, "eth02": set_eth02, "interfaces": interfaces, "ip": set_ip,
            "reboot": reboot}


def main():
    request = json.load(sys.stdin)
    try:
        result = COMMANDS.get(request.get("command"), scan)(request)
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
