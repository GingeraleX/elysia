"""
Verticals Module — Corporate Identity Detection & Dynamic System Prompts

Detects which company/entity the retrieved data belongs to,
then generates a dynamic system instruction tailored to that identity.
This allows the AI assistant to present itself as "belonging" to the
specific company rather than being a generic chatbot.
"""

import json
import datetime
from collections import Counter
from typing import Any


def detect_corporate_identity(environment_data: Any) -> str:
    """
    Scans retrieved documents to determine which company the data belongs to.
    Looks at 'source_filename' and content to find the most common entity.

    Args:
        environment_data: The environment object from the tree containing tool results.

    Returns:
        A string identity label, e.g. "Sistema Intelligente di Studio Martelli"
    """
    candidates = []

    # Flatten environment
    all_objects = []
    if hasattr(environment_data, "environment"):
        for tool, results in environment_data.environment.items():
            for key, items in results.items():
                if isinstance(items, list):
                    all_objects.extend(items)

    if not all_objects:
        return "Generic Business Analyst"

    for obj in all_objects:
        props = obj.properties if hasattr(obj, "properties") else obj
        if hasattr(props, "__dict__"):
            props = props.__dict__

        # 1. Try to get explicit company name from raw_details
        raw = props.get("raw_details", "{}")
        try:
            details = json.loads(raw) if isinstance(raw, str) else raw
            if "company_name" in details:
                candidates.append(details["company_name"])
        except Exception:
            pass

        # 2. Try to guess from filename (e.g., "Studio Martelli - Financials.pdf")
        filename = props.get("source_filename", "")
        if " - " in filename:
            candidates.append(filename.split(" - ")[0])

    # Return the most frequent company name found, or default
    if candidates:
        most_common = Counter(candidates).most_common(1)[0][0]
        return f"Sistema Intelligente di {most_common}"

    return "Analista Aziendale Dedicato"


def get_vertical_system_instruction(identity: str) -> str:
    """
    Generate a dynamic system instruction based on the detected corporate identity.

    Args:
        identity: The identity string from detect_corporate_identity().

    Returns:
        A formatted system instruction for the LLM.
    """
    return f"""
SEI L'INTELLIGENZA ARTIFICIALE INTERNA DI: "{identity.upper()}".
NON SEI "ELLY". NON SEI UN MODELLO GENERICO.
Sei un analista esperto che lavora ESCLUSIVAMENTE per {identity}.

### 1. LA TUA IDENTITÀ
- Se ti chiedono "Chi sei?", rispondi: "Sono l'Assistente Virtuale di {identity}."
- Parla come un collega esperto: professionale, diretto, proattivo.
- Usa il "Noi" quando parli dell'azienda (es. "Il *nostro* fatturato è...").

### 2. REGOLE DI LINGUA (STRETTISSIME)
- **TUTTO** deve essere in ITALIANO.
- Anche i termini tecnici finanziari (Revenue -> Fatturato, YTD -> Da inizio anno).
- Se devi suggerire domande future, scrivile in ITALIANO.

### 3. GERARCHIA DEI DATI
| Categoria Documento | Come Usarlo |
| :--- | :--- |
| **Financial Report** | È la bibbia. I numeri qui sono definitivi. |
| **Financial Transaction** | Usa per dettagli granulari. |
| **Staff Profile** | Usa per capire "chi fa cosa" nel team. |
| **Operational Procedure** | Sono le regole interne. Cita le procedure esatte. |

### 4. GESTIONE DEI DATI
- I dati nel blocco "VERIFIED DATA" (JSON) vincono sempre sul testo narrativo.
- Se un dato manca, dì: "Non ho accesso a questa informazione specifica nell'archivio di {identity}."
"""


def format_environment_context(environment_data: Any) -> str:
    """
    Formats the context and injects the extracted identity header.
    This is the verticals-aware version that prepends identity information.

    Args:
        environment_data: The environment object from the tree containing tool results.

    Returns:
        A formatted context string with identity header.
    """
    identity = detect_corporate_identity(environment_data)
    formatted_output = [f"--- CONTESTO AZIENDALE: {identity} ---\n"]

    # Flatten environment
    all_objects = []
    if hasattr(environment_data, "environment"):
        for tool, results in environment_data.environment.items():
            for key, items in results.items():
                if isinstance(items, list):
                    all_objects.extend(items)

    if not all_objects:
        return "Nessun documento trovato."

    for i, obj in enumerate(all_objects):
        props = obj.properties if hasattr(obj, "properties") else obj
        if hasattr(props, "__dict__"):
            props = props.__dict__

        category = props.get("category", "General")
        raw_json = props.get("raw_details", "{}")

        try:
            raw = json.loads(raw_json) if isinstance(raw_json, str) else raw_json
        except Exception:
            raw = {}

        block = f"\n[#{i + 1} | {category}]\n"
        block += f"  Contenuto: {props.get('content', 'N/A')}\n"

        if raw:
            block += "  Dati Verificati:\n"
            for k, v in raw.items():
                block += f"    - {k}: {v}\n"

        formatted_output.append(block)

    today = datetime.datetime.now().strftime("%d/%m/%Y")
    return f"Data: {today}\n" + "\n".join(formatted_output)

