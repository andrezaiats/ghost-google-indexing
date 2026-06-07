#!/usr/bin/env python3
"""
Register a Google Cloud Service Account as a verified owner of a domain
in Google Search Console, bypassing the web UI (which has a known bug
that rejects Service Account emails since ~May 2024).

This uses the Google Site Verification API with DNS TXT record proof.

Prerequisites:
  - pip install google-api-python-client google-auth
  - A Service Account JSON key file
  - The "Google Site Verification API" enabled in the same GCP project

Usage:
  1. Get the DNS TXT token:
     python3 verify-site-ownership.py --credentials /path/to/key.json --domain example.com get-token

  2. Add the TXT record to your domain's DNS (e.g. in Cloudflare):
     Name: @
     Value: (the token printed by step 1)

  3. Wait 1-2 minutes for DNS propagation, then verify:
     python3 verify-site-ownership.py --credentials /path/to/key.json --domain example.com verify
"""

import argparse
import sys

from google.oauth2 import service_account
from googleapiclient.discovery import build


def get_service(key_file):
    creds = service_account.Credentials.from_service_account_file(
        key_file, scopes=["https://www.googleapis.com/auth/siteverification"]
    )
    return build("siteVerification", "v1", credentials=creds)


def cmd_get_token(service, domain):
    print(f"Requesting DNS verification token for {domain}...")
    response = service.webResource().getToken(body={
        "verificationMethod": "DNS_TXT",
        "site": {"identifier": domain, "type": "INET_DOMAIN"},
    }).execute()

    print()
    print("Add a TXT record to your domain's DNS:")
    print(f"  Name:  @ (or {domain})")
    print(f"  Value: {response['token']}")
    print()
    print("Wait 1-2 minutes for propagation, then run:")
    print(f"  python3 {sys.argv[0]} --credentials <key.json> --domain {domain} verify")


def cmd_verify(service, domain):
    print(f"Verifying DNS for {domain}...")
    try:
        response = service.webResource().insert(
            verificationMethod="DNS_TXT",
            body={"site": {"identifier": domain, "type": "INET_DOMAIN"}},
        ).execute()
        print()
        print("Success! Service Account is now a verified Owner in Search Console.")
        print(f"  Resource ID: {response['id']}")
    except Exception as e:
        print()
        print(f"Verification failed. DNS may not have propagated yet.")
        print(f"  Error: {e}")
        sys.exit(1)


def main():
    parser = argparse.ArgumentParser(
        description="Register a Service Account as Search Console owner via DNS verification"
    )
    parser.add_argument(
        "--credentials", required=True,
        help="Path to the Service Account JSON key file"
    )
    parser.add_argument(
        "--domain", required=True,
        help="Domain to verify (e.g. example.com)"
    )
    parser.add_argument(
        "action", choices=["get-token", "verify"],
        help="get-token: get the DNS TXT value to add; verify: complete verification"
    )

    args = parser.parse_args()
    service = get_service(args.credentials)

    if args.action == "get-token":
        cmd_get_token(service, args.domain)
    elif args.action == "verify":
        cmd_verify(service, args.domain)


if __name__ == "__main__":
    main()
