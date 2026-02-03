/**
 * Embedding Router
 * Routes files to appropriate handlers based on MIME type
 */

import type { EmbeddingHandler } from "./types";
import { TextHandler } from "./handlers/text-handler";
import { CsvHandler } from "./handlers/csv-handler";
import { JsonHandler } from "./handlers/json-handler";
import { PdfHandler } from "./handlers/pdf-handler";
import { logInfo } from "../services/pipeline-logger";

export class EmbeddingRouter {
  private handlers: EmbeddingHandler[] = [
    new TextHandler(),
    new CsvHandler(),
    new JsonHandler(),
    new PdfHandler(),
  ];

  resolve(mime: string): EmbeddingHandler {
    // Normalize MIME type - remove charset and parameters
    const baseMime = mime.split(';')[0].trim().toLowerCase();
    
    logInfo(`[EmbeddingRouter] Resolving MIME: "${mime}" -> "${baseMime}"`);
    
    const handler = this.handlers.find((h) => {
      const supports = h.supports(baseMime);
      logInfo(`  [${h.constructor.name}] supports("${baseMime}") = ${supports}`);
      return supports;
    });
    
    if (!handler) {
      throw new Error(`❌ Unsupported file type: ${baseMime} (original: ${mime})`);
    }
    
    logInfo(`✅ Using handler: ${handler.constructor.name}`);
    return handler;
  }

  getSupportedTypes(): string[] {
    return ["text/plain", "text/csv", "application/json", "application/pdf"];
  }
}

