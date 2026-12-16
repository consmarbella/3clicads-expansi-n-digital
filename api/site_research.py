import ipaddress
import json
import socket
from urllib.parse import urljoin, urlsplit, urlunsplit
from urllib.robotparser import RobotFileParser

import urllib3
from bs4 import BeautifulSoup


USER_AGENT = "3ClicAdsResearch/1.0"
MAX_BYTES = 1_048_576
GLOBAL_IPV6 = ipaddress.ip_network("2000::/3")


def is_public_address(address):
    if not address.is_global or address.is_multicast or address.is_reserved:
        return False
    if address.version == 6:
        return address in GLOBAL_IPV6 and address.sixtofour is None and address.teredo is None
    return True


def public_target(url):
    try:
        parts = urlsplit(url)
        host = parts.hostname.encode("idna").decode("ascii") if parts.hostname else ""
        port = 443 if parts.scheme == "https" else 80
        if (parts.scheme not in {"http", "https"} or not host or parts.username is not None
                or parts.password is not None or parts.port not in {None, port}
                or "\\" in url or "%" in host):
            raise ValueError("Usa una URL pública HTTP o HTTPS.")
        answers = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        addresses = [ipaddress.ip_address(answer[4][0]) for answer in answers]
        if not addresses or any(not is_public_address(address) for address in addresses):
            raise ValueError("El dominio debe resolver únicamente a direcciones públicas.")
        return parts, host, port, str(addresses[0])
    except (UnicodeError, OSError) as error:
        raise ValueError("No se pudo resolver el dominio público.") from error


def fetch_page(url, *, obey_robots=True):
    for _ in range(4):
        parts, host, port, address = public_target(url)
        if obey_robots:
            robots_url = urlunsplit((parts.scheme, parts.netloc, "/robots.txt", "", ""))
            status, _, content, _ = fetch_page(robots_url, obey_robots=False)
            if status == 200:
                robots = RobotFileParser()
                robots.parse(content.decode("utf-8", errors="replace").splitlines())
                if not robots.can_fetch(USER_AGENT, url):
                    raise ValueError("El sitio restringe el acceso a esta página en robots.txt.")
            elif status not in {404, 410}:
                raise ValueError("No se pudo verificar el permiso en robots.txt.")

        timeout = urllib3.Timeout(connect=3, read=5)
        # Conecta a la IP validada sin repetir DNS. HTTPS verifica el dominio original.
        if parts.scheme == "https":
            pool = urllib3.HTTPSConnectionPool(address, port, timeout=timeout, cert_reqs="CERT_REQUIRED",
                                               assert_hostname=host, server_hostname=host)
        else:
            pool = urllib3.HTTPConnectionPool(address, port, timeout=timeout)
        path = urlunsplit(("", "", parts.path or "/", parts.query, ""))
        host_header = f"[{host}]" if ":" in host else host
        response = None
        try:
            response = pool.urlopen("GET", path, headers={"Host": host_header, "User-Agent": USER_AGENT,
                                   "Accept-Encoding": "identity"}, redirect=False, retries=False, preload_content=False)
            if response.status in {301, 302, 303, 307, 308} and response.headers.get("Location"):
                url = urljoin(url, response.headers["Location"])
                continue
            content = response.read(MAX_BYTES + 1, decode_content=False)
            if len(content) > MAX_BYTES or response.headers.get("Content-Encoding", "identity").lower() != "identity":
                raise ValueError("La respuesta supera el límite de lectura o usa compresión no solicitada.")
            return response.status, response.headers.get("Content-Type", ""), content, url
        finally:
            if response is not None:
                response.close()
            pool.close()
    raise ValueError("El sitio devolvió demasiadas redirecciones.")


def research_site(url):
    status, content_type, content, final_url = fetch_page(url)
    if status != 200 or "html" not in content_type.lower():
        raise ValueError("La URL debe devolver una página HTML pública.")
    soup = BeautifulSoup(content, "html.parser")
    description = soup.find("meta", attrs={"name": "description"})
    structured_data = []
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}, limit=20):
        try:
            structured_data.append(json.loads(script.get_text()))
        except (ValueError, RecursionError):
            continue
    headings = [{"level": item.name, "text": item.get_text(" ", strip=True)[:300]}
                for item in soup.find_all(["h1", "h2", "h3"], limit=60)]
    return {
        "url": final_url,
        "title": soup.title.get_text(" ", strip=True)[:300] if soup.title else "",
        "description": str(description.get("content", ""))[:500] if description else "",
        "headings": headings,
        "structured_data": structured_data,
        "text": " ".join(node.get_text(" ", strip=True) for node in soup.find_all(["p", "h1", "h2", "h3", "li"], limit=150))[:5000],
    }


def catalog_from_research(research):
    catalog = []
    seen = set()

    def collect(value, depth):
        if depth > 10 or len(catalog) >= 100:
            return
        if isinstance(value, list):
            for item in value:
                collect(item, depth + 1)
        if not isinstance(value, dict):
            return
        types = value.get("@type", [])
        if isinstance(types, str):
            types = [types]
        name = value.get("name")
        if isinstance(name, str) and name.strip() and isinstance(types, list):
            kind = next((item for item in types if item in ("Product", "Service")), None)
            key = (kind, name.strip().casefold())
            if kind and key not in seen:
                seen.add(key)
                catalog.append({
                    "producto": name.strip()[:300],
                    "rubro": value.get("category") if isinstance(value.get("category"), str) else kind,
                    "sku": value.get("sku") if isinstance(value.get("sku"), str) else None,
                    "source": research["url"],
                    "search_volume": None,
                    "cpc_estimate": None,
                    "competition": None,
                })
        for child in value.values():
            if isinstance(child, (list, dict)):
                collect(child, depth + 1)

    collect(research["structured_data"], 0)
    return catalog
