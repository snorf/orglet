#!/usr/bin/env python3
"""
archive-readonly, simple-salesforce leg: against an archive org, query and describe work, and create / update /
delete raise SalesforceRefusedRequest carrying INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE, with exactly one
HTTP request per refused call. One PASS/FAIL line per check; exit 1 on any FAIL.

Usage: BASE_URL=http://localhost:8095 python sf_readonly.py   (after prepare.mjs and an `orglet up` on that archive org)
Env: BASE_URL (default http://localhost:8081), ORGLET_USERNAME (admin@orglet.local),
     ORGLET_PASSWORD (x), API_VERSION (59.0).
"""
import json
import os
import sys
from collections import Counter
from urllib.parse import urlparse

import requests
from simple_salesforce import Salesforce, SalesforceLogin
from simple_salesforce.exceptions import SalesforceRefusedRequest

BASE_URL = os.environ.get("BASE_URL", "http://localhost:8081")
USERNAME = os.environ.get("ORGLET_USERNAME", "admin@orglet.local")
PASSWORD = os.environ.get("ORGLET_PASSWORD", "x")
API_VERSION = os.environ.get("API_VERSION", "59.0")
CODE = "INSERT_UPDATE_DELETE_NOT_ALLOWED_DURING_MAINTENANCE"
ARCHIVED_ID = "001000000000001AAA"
EXPECTED = 5


class HttpRewriteSession(requests.Session):
    """Copied from conformance/python/run.py (simple_salesforce always builds https:// URLs, a local orglet speaks
    plain HTTP), plus a per-(method, path) request counter."""

    def __init__(self):
        super().__init__()
        self.counts = Counter()

    def request(self, method, url, *args, **kwargs):
        if url.startswith("https://"):
            url = "http://" + url[len("https://"):]
        # simple_salesforce posts creates to .../sobjects/Account/ (trailing slash); count both forms as one path.
        self.counts[(method.upper(), urlparse(url).path.rstrip("/"))] += 1
        return super().request(method, url, *args, **kwargs)


def main():
    session = HttpRewriteSession()
    session_id, _instance = SalesforceLogin(username=USERNAME, password=PASSWORD, sf_version=API_VERSION, scratch_url=BASE_URL, session=session)
    sf = Salesforce(session_id=session_id, instance_url=BASE_URL, version=API_VERSION, session=session)
    results = []

    def check(name, fn):
        try:
            ok, detail = fn()
        except Exception as exc:  # noqa: BLE001 - a harness reports every failure and moves on
            results.append(False)
            print(f"FAIL {name} {type(exc).__name__}: {exc}")
            return
        results.append(ok)
        print(f"{'PASS' if ok else 'FAIL'} {name} {detail if isinstance(detail, str) else json.dumps(detail, separators=(',', ':'))}")

    def refused(method, path, call):
        key = (method, path)
        before = session.counts[key]
        try:
            call()
        except SalesforceRefusedRequest as exc:
            content = exc.content[0] if isinstance(exc.content, list) and exc.content else {}
            requests_sent = session.counts[key] - before
            return content.get("errorCode") == CODE and requests_sent == 1, {"errorCode": content.get("errorCode"), "requests": requests_sent}
        return False, "write was accepted"

    base = f"/services/data/v{API_VERSION}/sobjects/Account"

    def query_works():
        r = sf.query("SELECT Id, Name FROM Account")
        return r["totalSize"] == 1 and r["records"][0]["Name"] == "Archived Co" and r["records"][0]["Id"] == ARCHIVED_ID, [x["Name"] for x in r["records"]]

    def describe_works():
        d = sf.Account.describe()
        return len(d["fields"]) > 0, {"fields": len(d["fields"])}

    check("query_works", query_works)
    check("describe_works", describe_works)
    check("create_refused", lambda: refused("POST", base, lambda: sf.Account.create({"Name": "x"})))
    check("update_refused", lambda: refused("PATCH", f"{base}/{ARCHIVED_ID}", lambda: sf.Account.update(ARCHIVED_ID, {"Name": "y"})))
    check("delete_refused", lambda: refused("DELETE", f"{base}/{ARCHIVED_ID}", lambda: sf.Account.delete(ARCHIVED_ID)))

    passed = sum(1 for r in results if r)
    print(f"simple-salesforce: {passed}/{EXPECTED} passed")
    sys.exit(0 if passed == EXPECTED and len(results) == EXPECTED else 1)


if __name__ == "__main__":
    main()
