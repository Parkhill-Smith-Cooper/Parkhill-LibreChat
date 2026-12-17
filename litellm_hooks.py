"""LiteLLM proxy hooks for the "Auto" model (see litellm.yaml and CUSTOMIZATIONS.md).

Loaded by the `litellm` sidecar from the same Azure Files share as litellm.yaml
(/mnt/config). LiteLLM resolves `litellm_settings.callbacks` relative to the
config file's directory, so this file must be uploaded next to litellm.yaml.

Rule: when a request for `auto` carries an attachment (a document, PDF or image
part in any message), send it to Claude Opus instead of letting the complexity
router pick a tier. OpenAI rejects requests with more than 50 MB of files, while
Claude accepts requests up to 128 MB. LibreChat re-sends earlier files on every
turn, so the whole conversation stays on that model once a file has been added.
"""

import os

from litellm._logging import verbose_proxy_logger
from litellm.integrations.custom_logger import CustomLogger

ROUTED_MODEL = "auto"
FILE_MODEL = os.environ.get("AUTO_FILE_MODEL", "claude-opus-5-5")
ATTACHMENT_PART_TYPES = frozenset(
    {"file", "input_file", "image_url", "input_image", "document"}
)


def has_attachment(messages) -> bool:
    """True when any message carries a document or image content part."""
    if not isinstance(messages, list):
        return False
    for message in messages:
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, list):
            continue
        for part in content:
            if isinstance(part, dict) and part.get("type") in ATTACHMENT_PART_TYPES:
                return True
    return False


def report_real_model(data) -> None:
    """Name FILE_MODEL in the response instead of "auto", so LibreChat bills it.

    Skipping the complexity router also skips its `return_raw_model_name`, so set the
    same flag here. It is a LiteLLM internal: imported late so that a release without
    it only loses the billing name (the caller logs it), not the routing.
    """
    from litellm.constants import RETURN_RAW_MODEL_NAME_METADATA_KEY

    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        metadata = data["metadata"] = {}
    metadata[RETURN_RAW_MODEL_NAME_METADATA_KEY] = True


class AutoFileRouter(CustomLogger):
    async def async_pre_call_hook(self, user_api_key_dict, cache, data, call_type):
        try:
            if data.get("model") == ROUTED_MODEL and has_attachment(data.get("messages")):
                data["model"] = FILE_MODEL
                verbose_proxy_logger.info(
                    "[AutoFileRouter] attachment found; routing auto -> %s", FILE_MODEL
                )
                report_real_model(data)
        except Exception as error:  # Fail open: leave the request to the normal router.
            verbose_proxy_logger.warning("[AutoFileRouter] skipped: %s", error)
        return data


proxy_handler_instance = AutoFileRouter()
