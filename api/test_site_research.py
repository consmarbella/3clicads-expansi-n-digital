import socket
import unittest
from unittest.mock import patch

from site_research import catalog_from_research, fetch_page, public_target, research_site


class SiteResearchTest(unittest.TestCase):
    def test_dns_requires_all_addresses_to_be_public(self):
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))
                   for address in ("8.8.8.8", "127.0.0.1")]
        with patch("site_research.socket.getaddrinfo", return_value=answers):
            with self.assertRaisesRegex(ValueError, "direcciones públicas"):
                public_target("https://shop.example/product")

    def test_robots_disallow_prevents_page_request(self):
        with patch("site_research.public_target", wraps=public_target), \
             patch("site_research.socket.getaddrinfo", return_value=[
                 (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))
             ]), patch("site_research.urllib3.HTTPSConnectionPool") as pool:
            robot_response = pool.return_value.urlopen.return_value
            robot_response.status = 200
            robot_response.headers = {"Content-Type": "text/plain"}
            robot_response.read.return_value = b"User-agent: *\nDisallow: /blocked"
            with self.assertRaisesRegex(ValueError, "robots.txt"):
                fetch_page("https://shop.example/blocked")
            self.assertEqual(pool.return_value.urlopen.call_count, 1)

    def test_catalog_uses_page_evidence_and_has_no_estimated_metrics(self):
        html = b'''<title>Example store</title><h1>Store</h1>
        <script type="application/ld+json">{"@graph":[
        {"@type":"Product", "name":"Water bottle", "sku":"WB-1"},
        {"@type":"Product", "name":"Water bottle", "sku":"WB-1"}]}</script>'''
        with patch("site_research.fetch_page", return_value=(200, "text/html", html, "https://shop.example")):
            research = research_site("https://shop.example")
        self.assertEqual(research["headings"], [{"level": "h1", "text": "Store"}])
        self.assertEqual(catalog_from_research(research), [{
            "producto": "Water bottle", "rubro": "Product", "sku": "WB-1", "source": "https://shop.example",
            "search_volume": None, "cpc_estimate": None, "competition": None,
        }])
