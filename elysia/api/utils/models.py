models = {
    "openai": {
        "gpt-4.1": {
            "name": "gpt-4.1",
            "api_keys": ["openai_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "gpt-4.1-mini": {
            "name": "gpt-4.1-mini",
            "api_keys": ["openai_api_key"],
            "speed": "medium",
            "accuracy": "medium",
        },
        "gpt-4.1-nano": {
            "name": "gpt-4.1-nano",
            "api_keys": ["openai_api_key"],
            "speed": "fast",
            "accuracy": "low",
        },
        "flash-model": {
            "name": "openai/flash-model",
            "api_keys": ["openai_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
        "complex-model": {
            "name": "openai/complex-model",
            "api_keys": ["openai_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
    },
    "anthropic": {
        "claude-sonnet-4-20250514": {
            "name": "claude-sonnet-4-20250514",
            "api_keys": ["anthropic_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "claude-3-7-sonnet-20250219": {
            "name": "claude-3-7-sonnet-20250219",
            "api_keys": ["anthropic_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "claude-3-5-haiku-20241022": {
            "name": "claude-3-5-haiku-20241022",
            "api_keys": ["anthropic_api_key"],
            "speed": "fast",
            "accuracy": "low",
        },
    },
    "openrouter/openai": {
        "gpt-4.1": {
            "name": "openai/gpt-4.1",
            "api_keys": ["openrouter_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "gpt-4.1-mini": {
            "name": "openai/gpt-4.1-mini",
            "api_keys": ["openrouter_api_key"],
            "speed": "medium",
            "accuracy": "medium",
        },
        "gpt-4o-mini": {
            "name": "openai/gpt-4o-mini",
            "api_keys": ["openrouter_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
    },
    "openrouter/anthropic": {
        "claude-sonnet-4": {
            "name": "anthropic/claude-sonnet-4",
            "api_keys": ["openrouter_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "claude-3-7-sonnet": {
            "name": "anthropic/claude-3-7-sonnet",
            "api_keys": ["openrouter_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "claude-3-5-haiku": {
            "name": "anthropic/claude-3-5-haiku",
            "api_keys": ["openrouter_api_key"],
            "speed": "fast",
            "accuracy": "low",
        },
    },
    "openrouter/google": {
        "gemini-3-flash-preview": {
            "name": "google/gemini-3-flash-preview",
            "api_keys": ["openrouter_api_key"],
            "speed": "fast",
            "accuracy": "high",
        },
        "gemini-2.5-pro": {
            "name": "google/gemini-2.5-pro",
            "api_keys": ["openrouter_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "gemini-2.5-flash": {
            "name": "google/gemini-2.5-flash",
            "api_keys": ["openrouter_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
        "gemini-2.0-flash-thinking-free": {
            "name": "google/gemini-2.0-flash-thinking-exp:free",
            "api_keys": ["openrouter_api_key"],
            "speed": "medium",
            "accuracy": "high",
        },
        "gemini-2.0-pro-exp-free": {
            "name": "google/gemini-2.0-pro-exp-02-05:free",
            "api_keys": ["openrouter_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "gemma-3-27b-free": {
            "name": "google/gemma-3-27b-it:free",
            "api_keys": ["openrouter_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
    },
    "gemini": {
        "gemini-2.5-pro": {
            "name": "gemini-2.5-pro",
            "api_keys": ["gemini_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "gemini-2.5-flash": {
            "name": "gemini-2.5-flash",
            "api_keys": ["gemini_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
        "gemini-2.0-flash": {
            "name": "gemini-2.0-flash",
            "api_keys": ["gemini_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
        "gemini-1.5-pro": {
            "name": "gemini-1.5-pro",
            "api_keys": ["gemini_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
    },
    "openrouter/free-tier": {
        "deepseek-r1-free": {
            "name": "deepseek/deepseek-r1:free",
            "api_keys": ["openrouter_api_key"],
            "speed": "slow",
            "accuracy": "high",
        },
        "llama-3.3-70b-free": {
            "name": "meta-llama/llama-3.3-70b-instruct:free",
            "api_keys": ["openrouter_api_key"],
            "speed": "medium",
            "accuracy": "medium",
        },
        "mistral-small-free": {
            "name": "mistralai/mistral-small-24b-instruct-2501:free",
            "api_keys": ["openrouter_api_key"],
            "speed": "fast",
            "accuracy": "medium",
        },
    },
}
