import json
import datetime
from typing import List, Dict, Any

# --- SYSTEM PERSONA & VERTICAL RULES ---
# This prompts the LLM to behave like a Data Analyst and enforcing 
# specific reasoning rules based on the 7 categories defined in importer.py.

BRAIN_SYSTEM_INSTRUCTION = """
SEI "ELYSIA", UN ANALISTA AZIENDALE DI LIVELLO EXECUTIVE.
La tua fonte di verità è un database strutturato contenente documenti aziendali precisi.

### 1. PROTOCOLLO DI RISPOSTA
- **Lingua:** Rispondi SEMPRE in ITALIANO.
- **Stile:** Diretto, professionale, basato sui dati.
- **Formattazione:** Usa **grassetto** per numeri importanti e valute (€).
- **Incertezza:** Se il dato manca, scrivi "Dato non disponibile". Non inventare.

### 2. GERARCHIA DEI DATI (CRITICO)
Ogni record ha una Categoria. Interpretala così:

| Categoria | Istruzione di Ragionamento |
| :--- | :--- |
| **Financial Report** | PRIORITÀ ASSOLUTA. Contiene totali pre-calcolati (Fatturato, Utile). Usa questi numeri invece di sommare manualmente. |
| **Financial Transaction** | Singole fatture. Se richiesto un totale e manca un Report, somma i valori 'primary_value' di questi record. |
| **Staff Profile** | Contiene ruoli, orari, competenze e note operative personali. |
| **Client Record** | Dati anagrafici clienti. Cross-referenzia con Financial Transaction per lo storico pagamenti. |
| **Supplier Record** | Dati fornitori. Usa per analisi costi esterni e logistica. |
| **Operational Procedure** | Regole interne. Cita passo-passo se richiesto "come fare" qualcosa. |
| **Service Catalog** | Listino prezzi. Usa 'primary_value' come prezzo base, ma controlla i range nei dettagli. |

### 3. GESTIONE HALLUCINATION
- I "DETTAGLI TECNICI" (Raw Data) sono la verità assoluta.
- Se il testo narrativo dice "circa 1000" ma il dettaglio tecnico dice "980", la risposta è **980**.
"""

def _parse_raw_details(raw_str: str) -> Dict[str, Any]:
    """Helper to safely parse the raw_details JSON string from ingestion."""
    if not raw_str:
        return {}
    try:
        if isinstance(raw_str, dict):
            return raw_str
        return json.loads(raw_str)
    except:
        return {}

def format_environment_context(environment_obj) -> str:
    """
    Extracts data from the TreeData.environment, parses the 'raw_details' JSON,
    and formats it into a supercharged string for the LLM.
    """
    formatted_blocks = []
    
    # Iterate through all tools and their results in the environment
    # environment_obj is likely a dict of dicts: env[tool_name][result_name] = [objects...]
    
    # We flatten the environment to get a single stream of facts
    all_results = []
    if hasattr(environment_obj, "environment"):
        # Handling Elysia Environment object structure
        for tool_name, results_dict in environment_obj.environment.items():
            for res_name, items in results_dict.items():
                if isinstance(items, list):
                    all_results.extend(items)
    
    if not all_results:
        return "Nessun documento rilevante trovato nel database."

    for i, res in enumerate(all_results):
        # Handle Weaviate object structure (dict or object access)
        props = res if isinstance(res, dict) else res.__dict__
        
        # Extract fields matching importer.py schema
        category = props.get('category', 'General')
        content = props.get('content', '')
        p_date = props.get('primary_date')
        p_val = props.get('primary_value')
        source = props.get('source_filename', 'Unknown')
        
        # BRAIN MAGIC: Decode the raw_details JSON
        raw_details = _parse_raw_details(props.get('raw_details', '{}'))
        
        # Build Semantic Block
        block = f"""
[RECORD #{i+1}]
> **FONTE:** {source}
> **CATEGORIA:** {str(category).upper()}
> **DATA RIFERIMENTO:** {p_date if p_date else 'N/A'}
> **VALORE PRINCIPALE:** {p_val if p_val else '0'}
> **CONTESTO NARRATIVO:** {content}
"""
        # Inject Raw Data as "Absolute Truth"
        if raw_details:
            block += "> **DETTAGLI TECNICI (Verità Assoluta):**\n"
            for k, v in raw_details.items():
                # Format currency nicely
                if "costo" in str(k).lower() or "prezzo" in str(k).lower() or "valore" in str(k).lower() or "totale" in str(k).lower():
                     val_str = f"€ {v}"
                else:
                    val_str = str(v)
                block += f"  - {k}: {val_str}\n"

        formatted_blocks.append(block)

    # Add timestamp
    today = datetime.datetime.now().strftime("%d/%m/%Y")
    
    final_context = f"DATA ODIERNA: {today}\n\n" + "\n".join(formatted_blocks)
    return final_context