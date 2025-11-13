import dspy
from logging import Logger

# Elysia Core
from elysia.objects import Tool, Result, Status
from elysia.tree.objects import TreeData
from elysia.util.client import ClientManager
from elysia.util.elysia_chain_of_thought import ElysiaChainOfThought

# --- FIX 1: Import TextWithTitle instead of TextWithCitations ---
from elysia.tools.text.objects import TextWithTitle

# The Brain (Cognitive Layer)
from elysia.api.utils.verticals import (
    format_environment_context, 
    get_vertical_system_instruction, 
    detect_corporate_identity
)

# --- 1. DEFINING THE DSPY SIGNATURE ---
class CorporateAnalystPrompt(dspy.Signature):
    """
    You are the Internal AI Analyst for the specific company identified in the system instructions.
    Answer the user query acting as an internal employee.
    """
    
    # Inputs
    business_data_context = dspy.InputField(
        desc="Structured data from vector DB, containing Financials, Staff, Procedures."
    )
    system_instructions = dspy.InputField(
        desc="Identity definitions (Who you are) and operational rules (Language, Data Hierarchy)."
    )
    user_query = dspy.InputField(
        desc="The specific question asked by the user."
    )

    # Outputs
    reasoning = dspy.OutputField(
        desc="Logic steps. 1. Identify intent. 2. Select priority data. 3. Formulate answer."
    )
    
    response = dspy.OutputField(
        desc="Final answer in Italian. Professional, Executive tone, Markdown formatted."
    )
    
    suggested_follow_up_it = dspy.OutputField(
        desc="Generate 3 short, logical follow-up questions in Italian. Format: 'Domanda 1? | Domanda 2? | Domanda 3?'"
    )

# --- 2. THE TOOL IMPLEMENTATION ---
class CorporateAnalyst(Tool):
    def __init__(self, logger: Logger | None = None, **kwargs):
        super().__init__(
            name="corporate_analyst",
            description="""
            Primary interface for ALL business queries.
            Handles: Financials, Staff, Procedures, and IDENTITY questions ("Who are you?").
            Use this tool if ANY documents are found in the environment.
            This tool parses raw technical data to prevent hallucinations on numbers.
            """,
            status="Consulting Corporate Knowledge Base...",
            inputs={}, # No inputs needed from LLM, we use the Environment directly
            end=True,  # This tool can provide the final answer
            **kwargs
        )
        self.logger = logger

    async def is_tool_available(
        self,
        tree_data: TreeData,
        base_lm: dspy.LM,
        complex_lm: dspy.LM,
        client_manager: ClientManager | None = None,
        **kwargs,
    ):
        """
        Only available if we have retrieved data in the environment.
        This prevents falling back to "Elly" if we actually have documents to talk about.
        """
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
        yield Status("Identifying Corporate Context...")

        # 1. Detect Identity & Format Context
        # This calls the logic from verticals.py to parse the 'raw_details' JSON
        identity = detect_corporate_identity(tree_data.environment)
        supercharged_context = format_environment_context(tree_data.environment)
        system_prompt = get_vertical_system_instruction(identity)

        if self.logger:
            self.logger.debug(f"[Analyst] Detected Identity: {identity}")

        # 2. Initialize Chain of Thought
        # We set environment=False because we are manually injecting the *better* context
        analyst_chain = ElysiaChainOfThought(
            CorporateAnalystPrompt,
            tree_data=tree_data,
            reasoning=True,
            environment=False, 
            tasks_completed=True,
            message_update=False
        )

        yield Status(f"Generating response as {identity}...")

        # --- SAFE USER QUERY RETRIEVAL ---
        user_q = "Summarize context."
        
        # Method A: Direct Attribute
        if hasattr(tree_data, "user_prompt") and tree_data.user_prompt:
            user_q = tree_data.user_prompt
        # Method B: Conversation History Fallback
        elif hasattr(tree_data, "conversation_history") and len(tree_data.conversation_history) > 0:
            # Find last user message
            for msg in reversed(tree_data.conversation_history):
                if msg.get('role') == 'user':
                    user_q = msg.get('content', "Summarize context.")
                    break
        # ---------------------------------

        # 3. Execute the LLM Call
        # We pass the supercharged context and the strict instructions here
        prediction = await analyst_chain.aforward(
            lm=complex_lm, # Use complex_lm for better reasoning on numbers
            business_data_context=supercharged_context,
            system_instructions=system_prompt,
            user_query=user_q
        )

        # 4. Format Output & Append Italian Suggestions
        final_text = prediction.response
        
        if prediction.suggested_follow_up_it:
             # Parse the pipe-separated string into a list
             questions = prediction.suggested_follow_up_it.split("|")
             clean_qs = [q.strip() for q in questions if "?" in q]
             
             if clean_qs:
                 final_text += "\n\n**Possibili approfondimenti:**\n" + "\n".join([f"- {q}" for q in clean_qs])

        # --- FIX 2: Yield TextWithTitle (which accepts 'text') ---
        yield TextWithTitle(
            text=final_text,
            title=f"Analisi: {identity}"
        )