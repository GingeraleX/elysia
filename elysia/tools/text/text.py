# Prompt Executors
#
import dspy
import dspy.predict

from elysia.util.elysia_chain_of_thought import ElysiaChainOfThought

# LLM
from elysia.objects import Response, Tool
from elysia.tools.text.objects import TextWithTitle, TextWithCitations
from elysia.tools.text.prompt_templates import (
    SummarizingPrompt,
    TextResponsePrompt,
    CitedSummarizingPrompt,
)

# Objects
from elysia.tree.objects import TreeData
from elysia.util.client import ClientManager

# --- IMPORT THE BRAIN ---
from elysia.api.core.brain import format_environment_context, BRAIN_SYSTEM_INSTRUCTION


class CitedSummarizer(Tool):
    def __init__(self, **kwargs):
        super().__init__(
            name="cited_summarize",
            description="""
            Summarize retrieved information for the user when all relevant data has been gathered.
            Provides a text response, and may end the conversation, but unlike text_response tool, can be used mid-conversation.
            Avoid for general questions where text_response is available.
            Summarisation text is directly displayed to the user.
            Most of the time, you can choose end_actions to be True to end the conversation with a summary.
            This is a good way to end the conversation.
            """,
            status="Summarizing...",
            inputs={},
            end=True,
        )

    async def is_tool_available(
        self,
        tree_data: TreeData,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        return not tree_data.environment.is_empty()

    async def __call__(
        self,
        tree_data: TreeData,
        inputs: dict,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        # --- BRAIN INTEGRATION ---
        # 1. Transform the environment using the Brain's parser
        # This decodes the JSON raw_details from importer.py into readable text
        supercharged_context = format_environment_context(tree_data.environment)

        summarizer = ElysiaChainOfThought(
            CitedSummarizingPrompt,
            tree_data=tree_data,
            reasoning=False,
            impossible=False,
            # We set environment=False to bypass the default generic formatter
            # because we are supplying a superior one manually.
            environment=False, 
            tasks_completed=True,
            message_update=False,
        )

        # 2. Inject the Brain's context and System Instructions into dspy
        summary = await summarizer.aforward(
            lm=base_lm,
            context=supercharged_context,
            instructions=BRAIN_SYSTEM_INSTRUCTION
        )

        yield TextWithCitations(
            cited_texts=summary.cited_text,
            title=summary.subtitle,
        )


class Summarizer(Tool):
    def __init__(self, **kwargs):
        super().__init__(
            name="summarize",
            description="""
            Summarize retrieved information for the user when all relevant data has been gathered.
            Provides a text response, and may end the conversation, but unlike text_response tool, can be used mid-conversation.
            Avoid for general questions where text_response is available.
            Summarisation text is directly displayed to the user.
            This summarizer will also include citations in the summary, so relevant information must be in the environment for this tool.
            Most of the time, you can choose end_actions to be True to end the conversation with a summary.
            This is a good way to end the conversation.
            """,
            status="Summarizing...",
            inputs={},
            end=True,
        )

    async def is_tool_available(
        self,
        tree_data: TreeData,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        # when the environment is non empty
        return not tree_data.environment.is_empty()

    async def __call__(
        self,
        tree_data: TreeData,
        inputs: dict,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        # --- BRAIN INTEGRATION ---
        supercharged_context = format_environment_context(tree_data.environment)

        summarizer = ElysiaChainOfThought(
            SummarizingPrompt,
            tree_data=tree_data,
            # Bypass default environment formatting
            environment=False,
            tasks_completed=True,
            message_update=False,
        )

        # Inject Brain context
        summary = await summarizer.aforward(
            lm=base_lm,
            context=supercharged_context,
            instructions=BRAIN_SYSTEM_INSTRUCTION
        )

        yield TextWithTitle(text=summary.summary, title=summary.subtitle)


class TextResponse(Tool):
    def __init__(self, **kwargs):
        super().__init__(
            name="final_text_response",
            description="",
            status="Writing response...",
            inputs={},
            end=True,
        )

    async def __call__(
        self,
        tree_data: TreeData,
        inputs: dict,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        # Note: TextResponse usually relies more on conversation history
        # than retrieved documents, but if documents exist, we should use the Brain.
        
        has_docs = not tree_data.environment.is_empty()
        custom_context = None
        custom_instructions = None

        if has_docs:
            custom_context = format_environment_context(tree_data.environment)
            custom_instructions = BRAIN_SYSTEM_INSTRUCTION

        text_response = ElysiaChainOfThought(
            TextResponsePrompt,
            tree_data=tree_data,
            # If we have docs, use Brain (env=False), otherwise default (env=True/False doesn't matter much if empty)
            environment=not has_docs, 
            tasks_completed=True,
            message_update=False,
        )

        # Conditionally pass arguments only if we have data to supercharge
        kwargs_to_pass = {"lm": base_lm}
        if has_docs:
            kwargs_to_pass["context"] = custom_context
            kwargs_to_pass["instructions"] = custom_instructions

        output = await text_response.aforward(**kwargs_to_pass)

        yield Response(text=output.response)


class FakeTextResponse(Tool):
    def __init__(self, **kwargs):
        super().__init__(
            name="text_response",
            description="""
            End the conversation. This should be used when the user has finished their query, or you have nothing more to do except reply.
            You should use this to answer conversational questions not related to other tools. But do not use this as a source of information.
            All information should be from the environment if answering a complex question or an explanation.
            If there is an error and you could not complete a task, use this tool to suggest a brief reason why.
            If, for example, there is a missing API key, then the user needs to add it to the settings (which you should inform them of).
            Or you cannot connect to weaviate, then the user needs to input their API keys in the settings.
            If there are no collections available, the user needs to analyze this in the 'data' tab.
            If there are other problems, and it looks like the user can fix it, then provide a suggestion.
            """,
            status="Writing response...",
            inputs={
                "text": {
                    "type": str,
                    "description": (
                        "The text to display to the user. Speak directly to them, do not say 'the user' or similar. "
                        "If you have achieved the goal, give a satisfying answer to their original prompt (user_prompt). "
                        "If you have not achieved the goal, explain. "
                        "If you know why, explain any shortcomings, maybe it was a limitation, a misunderstanding, a problem with the data. "
                        "Your suggestions should be useful to the user so they know if there is something possible to fix or do as a follow up. "
                        "Sometimes you can ask for clarification. "
                        "Be polite, professional, apologetic if necessary but above all - helpful! "
                        "Only provide a response in text, not using any variables or otherwise. "
                        "The text in this field is the DIRECT response to the user that will be displayed to them, and ending the conversation afterwards."
                    ),
                    "default": "",
                }
            },
            end=True,
        )

    async def __call__(
        self,
        tree_data: TreeData,
        inputs: dict,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        yield Response(text=inputs["text"])