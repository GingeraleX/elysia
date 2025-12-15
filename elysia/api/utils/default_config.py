from cryptography.fernet import InvalidToken
from weaviate.classes.query import Filter

from elysia.api.core.log import logger
from elysia.api.utils.config import Config
from elysia.api.utils.encryption import decrypt_api_keys
from elysia.util.client import ClientManager


async def get_default_config(
    client_manager: ClientManager,
    user_id: str,
    config_collection_name: str = "ELYSIA_CONFIG__",
) -> Config | None:
    """
    Load the user's saved default config from Weaviate, if there is one.

    Args:
        client_manager (ClientManager): The client manager pointing at the user's
            config collection.
        user_id (str): The user whose default config is requested.
        config_collection_name (str): Optional. The collection that stores configs.

    Returns:
        (Config | None): The saved default config, or None when the collection or
            the default row does not exist (or its API keys cannot be decrypted).
    """
    async with client_manager.connect_to_async_client() as client:
        if not await client.collections.exists(config_collection_name):
            return None

        collection = client.collections.get(config_collection_name)
        default_configs = await collection.query.fetch_objects(
            filters=Filter.all_of(
                [
                    Filter.by_property("default").equal(True),
                    Filter.by_property("user_id").equal(user_id),
                ]
            )
        )

        if len(default_configs.objects) > 0:
            default_config: dict = default_configs.objects[0].properties  # type: ignore
            try:
                default_config["settings"] = decrypt_api_keys(
                    default_config["settings"]
                )
            except InvalidToken:
                logger.warning(f"Invalid token for default config, returning None")
                return None
            return Config.from_json(default_config)
        else:
            return None
