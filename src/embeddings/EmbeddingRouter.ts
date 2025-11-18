﻿/**
 * Embedding Router
 * Routes files to appropriate handlers based on MIME type
 */

import { EmbeddingHandler } from "./types";
import { TextHandler } from "./handlers/TextHandler";
import { CsvHandler } from "./handlers/CsvHandler";
import { JsonHandler } from "./handlers/JsonHandler";
import { PdfHandler } from "./handlers/PdfHandler";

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
    
    console.log(`[EmbeddingRouter] Resolving MIME: "${mime}" -> "${baseMime}"`);
    
    const handler = this.handlers.find((h) => {
      const supports = h.supports(baseMime);
      console.log(`  [${h.constructor.name}] supports("${baseMime}") = ${supports}`);
      return supports;
    });
    
    if (!handler) {
      throw new Error(`❌ Unsupported file type: ${baseMime} (original: ${mime})`);
    }
    
    console.log(`✅ Using handler: ${handler.constructor.name}`);
    return handler;
  }

  getSupportedTypes(): string[] {
    return ["text/plain", "text/csv", "application/json", "application/pdf"];
  }
}

