"""
Supabase client module for Hombre.

Provides lazy-initialized clients with anon and service role keys.
If Supabase isn't configured, everything falls back to file-based storage.
"""

import logging
import os

log = logging.getLogger("hombre")

_client = None
_admin_client = None


def _get_url() -> str:
    return os.environ.get("SUPABASE_URL", "").strip()


def _get_key() -> str:
    return os.environ.get("SUPABASE_KEY", "").strip()


def _get_service_key() -> str:
    return os.environ.get("SUPABASE_SERVICE_KEY", "").strip()


def get_client():
    """Get the Supabase client (anon key)."""
    global _client
    url = _get_url()
    key = _get_key()
    if _client is None and url and key:
        from supabase import create_client

        _client = create_client(url, key)
        log.info("Supabase anon client initialized")
    return _client


def new_client():
    """A separate anon client for one sign-in.

    Signing in stores the user's session on the client, so the shared client
    must not be used for it.
    """
    if not is_configured():
        return None
    from supabase import ClientOptions, create_client

    # No background refresh: its timer would outlive the request.
    options = ClientOptions(auto_refresh_token=False, persist_session=False)
    return create_client(_get_url(), _get_key(), options)


def get_admin_client():
    """Get the Supabase admin client (service key)."""
    global _admin_client
    url = _get_url()
    service_key = _get_service_key()
    if _admin_client is None and url and service_key:
        from supabase import create_client

        _admin_client = create_client(url, service_key)
        log.info("Supabase admin client initialized")
    return _admin_client


def is_configured() -> bool:
    """Check if Supabase is configured."""
    return bool(_get_url() and _get_key())


def is_admin_configured() -> bool:
    """Check if Supabase admin (service key) is configured."""
    return bool(_get_url() and _get_service_key())


def reset_clients() -> None:
    """Reset clients (for testing or reconfiguration)."""
    global _client, _admin_client
    _client = None
    _admin_client = None
