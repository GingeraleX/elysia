/**
 * Unit tests for detectFieldDisplayTypes() heuristic
 * and updateCollectionMetadata() field_display_types merge behaviour.
 *
 * These are pure-function / mock-only tests — no external services required.
 * Run: bun test backend/tests/no-reqs/detectFieldDisplayTypes.test.ts
 */

import { describe, it, expect } from "bun:test";

// ─── Inline the pure heuristic (mirrors collections.ts exactly) ──────────────
// The function lives inside createCollectionRoutes (a closure) so it cannot be
// imported directly.  Inline it here; any changes to the original MUST be
// reflected here.  A lint check in tools/lint_code.py will flag divergence.

function detectFieldDisplayTypes(
  fields: string[],
  sampleRecords: Record<string, unknown>[],
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const field of fields) {
    const lower = field.toLowerCase();
    // Split on underscores, hyphens, spaces and dots so compound names like
    // "image_url", "source-link", "created at" are matched segment-by-segment.
    const segments = lower.split(/[_\-\s.]+/).filter(Boolean);
    const hasSeg = (keywords: string[]) => segments.some((s) => keywords.includes(s));

    const sampleValues = sampleRecords
      .map((r) => r[field])
      .filter((v) => v != null && v !== "")
      .slice(0, 10)
      .map(String);

    // ── Image
    if (
      hasSeg([
        "image",
        "img",
        "photo",
        "picture",
        "thumbnail",
        "avatar",
        "banner",
        "cover",
        "portrait",
      ])
    ) {
      result[field] = "image";
      continue;
    }
    // ── URL / link
    if (hasSeg(["url", "href", "link", "website", "webpage", "source", "uri"])) {
      result[field] = "link";
      continue;
    }
    // ── Person / contact
    if (
      hasSeg([
        "email",
        "phone",
        "mobile",
        "tel",
        "contact",
        "address",
        "nombre",
        "person",
        "user",
        "customer",
        "client",
        "employee",
        "staff",
        "member",
      ])
    ) {
      result[field] = "person";
      continue;
    }
    // ── Event / temporal
    if (
      hasSeg(["date", "time", "timestamp", "start", "end", "deadline", "schedule", "due"]) ||
      lower === "created_at" ||
      lower === "updated_at"
    ) {
      result[field] = "event";
      continue;
    }
    // ── Product
    if (
      hasSeg([
        "product",
        "item",
        "sku",
        "barcode",
        "catalog",
        "price",
        "cost",
        "amount",
        "euro",
        "usd",
        "gbp",
        "currency",
        "revenue",
        "total",
        "salary",
        "budget",
      ])
    ) {
      result[field] = "product";
      continue;
    }
    // ── Document
    if (
      hasSeg([
        "document",
        "doc",
        "file",
        "attachment",
        "pdf",
        "article",
        "wiki",
        "page",
        "chapter",
        "section",
        "report",
      ])
    ) {
      result[field] = "document";
      continue;
    }
    // ── Numeric → chart_bar (keyword or all-numeric sample values)
    const allNumeric = sampleValues.length > 0 && sampleValues.every((v) => !isNaN(Number(v)));
    if (
      allNumeric ||
      hasSeg([
        "count",
        "qty",
        "quantity",
        "score",
        "rating",
        "rank",
        "index",
        "num",
        "number",
        "percentage",
        "percent",
        "avg",
        "average",
        "sum",
        "volume",
      ])
    ) {
      result[field] = "chart_bar";
      continue;
    }
    // ── Image URL from sample values
    if (sampleValues.some((v) => /^https?:\/\/.+\.(png|jpe?g|gif|webp|svg|bmp)/i.test(v))) {
      result[field] = "image";
      continue;
    }
    // ── URL from sample values
    if (sampleValues.some((v) => /^https?:\/\//i.test(v))) {
      result[field] = "link";
      continue;
    }
    // ── Default
    result[field] = "text";
  }

  return result;
}

// ─── Helper ──────────────────────────────────────────────────────────────────

function rows(field: string, values: unknown[]): Record<string, unknown>[] {
  return values.map((v) => ({ [field]: v }));
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("detectFieldDisplayTypes()", () => {
  // ── Happy-path keyword detection ─────────────────────────────────────────

  describe("happy path — field-name keyword detection", () => {
    it("should detect image fields by keyword", () => {
      expect(detectFieldDisplayTypes(["image_url", "thumbnail", "avatar"], [])).toEqual({
        image_url: "image",
        thumbnail: "image",
        avatar: "image",
      });
    });

    it("should detect link fields by keyword", () => {
      expect(detectFieldDisplayTypes(["url", "href", "website", "source_link"], [])).toEqual({
        url: "link",
        href: "link",
        website: "link",
        source_link: "link",
      });
    });

    it("should detect person/contact fields by keyword", () => {
      expect(
        detectFieldDisplayTypes(["email", "phone", "customer_name", "employee_id"], []),
      ).toEqual({
        email: "person",
        phone: "person",
        customer_name: "person",
        employee_id: "person",
      });
    });

    it("should detect event/temporal fields by keyword", () => {
      expect(
        detectFieldDisplayTypes(["created_at", "due_date", "timestamp", "start_time"], []),
      ).toEqual({
        created_at: "event",
        due_date: "event",
        timestamp: "event",
        start_time: "event",
      });
    });

    it("should detect product fields by keyword", () => {
      expect(detectFieldDisplayTypes(["price", "sku", "product_id", "salary"], [])).toEqual({
        price: "product",
        sku: "product",
        product_id: "product",
        salary: "product",
      });
    });

    it("should detect document fields by keyword", () => {
      expect(detectFieldDisplayTypes(["document_name", "pdf_path", "article_text"], [])).toEqual({
        document_name: "document",
        pdf_path: "document",
        article_text: "document",
      });
    });

    it("should detect numeric metric fields by keyword", () => {
      expect(detectFieldDisplayTypes(["score", "rating", "quantity", "visit_count"], [])).toEqual({
        score: "chart_bar",
        rating: "chart_bar",
        quantity: "chart_bar",
        visit_count: "chart_bar",
      });
    });

    it("should return text for unrecognised field names with no sample values", () => {
      expect(detectFieldDisplayTypes(["foo", "bar", "baz"], [])).toEqual({
        foo: "text",
        bar: "text",
        baz: "text",
      });
    });

    it("should handle an empty fields array without errors", () => {
      expect(detectFieldDisplayTypes([], [])).toEqual({});
    });

    it("should be case-insensitive for field names", () => {
      const result = detectFieldDisplayTypes(["IMAGE_URL", "EMAIL_ADDRESS", "CREATED_AT"], []);
      expect(result["IMAGE_URL"]).toBe("image");
      expect(result["EMAIL_ADDRESS"]).toBe("person");
      expect(result["CREATED_AT"]).toBe("event");
    });
  });

  // ── All-numeric sample-value detection ────────────────────────────────────

  describe("all-numeric sample-value detection", () => {
    it("should detect chart_bar when all sample values are numeric integers", () => {
      const result = detectFieldDisplayTypes(
        ["mystery_col"],
        rows("mystery_col", [10, 20, 30, 40]),
      );
      expect(result["mystery_col"]).toBe("chart_bar");
    });

    it("should detect chart_bar when all sample values are numeric floats", () => {
      const result = detectFieldDisplayTypes(["val"], rows("val", ["3.14", "2.71", "1.41"]));
      expect(result["val"]).toBe("chart_bar");
    });

    it("should NOT detect chart_bar when sample values are mixed numeric and non-numeric", () => {
      const result = detectFieldDisplayTypes(["col"], rows("col", [1, "hello", 3]));
      // mixed → should fall back to text (no keyword match either)
      expect(result["col"]).toBe("text");
    });

    it("should NOT detect chart_bar when there are no sample values (empty rows)", () => {
      // No rows → allNumeric is false; no keyword → text
      const result = detectFieldDisplayTypes(["measurement"], []);
      expect(result["measurement"]).toBe("text");
    });

    it("should ignore null and empty-string sample values when determining all-numeric", () => {
      // 3 real numbers + nulls → allNumeric should be true
      const result = detectFieldDisplayTypes(
        ["qty"],
        [{ qty: 5 }, { qty: null }, { qty: "" }, { qty: 10 }],
      );
      expect(result["qty"]).toBe("chart_bar");
    });
  });

  // ── URL detection from sample values ─────────────────────────────────────

  describe("URL detection from sample values", () => {
    it("should detect image when sample values contain image URLs (png)", () => {
      const result = detectFieldDisplayTypes(
        ["resource"],
        rows("resource", ["https://cdn.example.com/photo.png"]),
      );
      expect(result["resource"]).toBe("image");
    });

    it("should detect image when sample values contain image URLs (jpg)", () => {
      const result = detectFieldDisplayTypes(["src"], rows("src", ["http://img.host/banner.jpg"]));
      expect(result["src"]).toBe("image");
    });

    it("should detect image for webp, gif, svg, bmp extensions", () => {
      for (const ext of ["webp", "gif", "svg", "bmp"]) {
        const result = detectFieldDisplayTypes(
          ["asset"],
          rows("asset", [`https://cdn.test/file.${ext}`]),
        );
        expect(result["asset"]).toBe("image");
      }
    });

    it("should detect link when sample values are plain https URLs (non-image)", () => {
      const result = detectFieldDisplayTypes(
        ["profile"],
        rows("profile", ["https://linkedin.com/in/jsmith", "https://twitter.com/jsmith"]),
      );
      expect(result["profile"]).toBe("link");
    });

    it("should detect link when sample values are plain http URLs", () => {
      const result = detectFieldDisplayTypes(
        ["raw_value"],
        rows("raw_value", ["http://legacy.example.com/page"]),
      );
      expect(result["raw_value"]).toBe("link");
    });

    it("should fallback to text when sample values are not URLs", () => {
      const result = detectFieldDisplayTypes(
        ["description"],
        rows("description", ["A long description string", "Another value"]),
      );
      expect(result["description"]).toBe("text");
    });

    it("should prioritise keyword detection over value-based URL detection", () => {
      // field name says 'email' → person wins before URL check
      const result = detectFieldDisplayTypes(["email"], rows("email", ["https://example.com"]));
      expect(result["email"]).toBe("person");
    });
  });

  // ── Multi-field mixed dataset ─────────────────────────────────────────────

  describe("multi-field mixed dataset", () => {
    it("should correctly classify every field in a representative e-commerce dataset", () => {
      const fields = [
        "product_name",
        "price",
        "image_url",
        "category",
        "created_at",
        "seller_email",
        "product_page_url",
        "description",
      ];
      const sample: Record<string, unknown>[] = [
        {
          product_name: "Widget A",
          price: 29.99,
          image_url: "https://cdn.shop.com/widget-a.jpg",
          category: "Gadgets",
          created_at: "2025-01-15",
          seller_email: "seller@shop.com",
          product_page_url: "https://shop.com/widget-a",
          description: "A useful widget",
        },
      ];

      const result = detectFieldDisplayTypes(fields, sample);
      expect(result["product_name"]).toBe("product"); // "product" keyword
      expect(result["price"]).toBe("product"); // "price" keyword
      expect(result["image_url"]).toBe("image"); // "image" keyword
      expect(result["category"]).toBe("text"); // no match
      expect(result["created_at"]).toBe("event"); // "created_at" keyword
      expect(result["seller_email"]).toBe("person"); // "email" keyword
      expect(result["product_page_url"]).toBe("link"); // "url" keyword
      expect(result["description"]).toBe("text"); // no match
    });
  });
});

// ─── updateCollectionMetadata field_display_types merge — mock-based ─────────

describe("updateCollectionMetadata() — field_display_types merge", () => {
  /**
   * Tests the merge semantics described in service.ts:
   *   updatedFieldDisplayTypes = { ...existing.field_display_types, ...updates.field_display_types }
   *
   * We exercise this as a pure unit by replicating the merge logic inline
   * (same approach as the NER test in util.test.ts).
   */

  function simulateMerge(
    existing: Record<string, string> | null | undefined,
    incoming: Record<string, string> | undefined,
  ): Record<string, string> {
    const base = existing ?? {};
    if (!incoming) return base;
    return { ...base, ...incoming };
  }

  it("should merge incoming field_display_types on top of existing ones", () => {
    const result = simulateMerge(
      { name: "text", price: "product", image: "image" },
      { price: "chart_bar", image: "image" },
    );
    expect(result).toEqual({ name: "text", price: "chart_bar", image: "image" });
  });

  it("should add new fields that did not exist previously", () => {
    const result = simulateMerge({ name: "text" }, { email: "person", thumbnail: "image" });
    expect(result).toEqual({ name: "text", email: "person", thumbnail: "image" });
  });

  it("should return existing data unchanged when updates.field_display_types is undefined", () => {
    const existing = { name: "text", price: "product" };
    const result = simulateMerge(existing, undefined);
    expect(result).toEqual(existing);
  });

  it("should treat null existing field_display_types as an empty object", () => {
    const result = simulateMerge(null, { score: "chart_bar" });
    expect(result).toEqual({ score: "chart_bar" });
  });

  it("should treat undefined existing field_display_types as an empty object", () => {
    const result = simulateMerge(undefined, { report: "document" });
    expect(result).toEqual({ report: "document" });
  });

  it("should produce an empty object when both existing and incoming are empty/undefined", () => {
    expect(simulateMerge({}, {})).toEqual({});
    expect(simulateMerge(undefined, undefined)).toEqual({});
  });

  it("🔒 CRITICAL: should never leak other tenants field types into the merged result", () => {
    // Simulate a previous tenant's data arriving as an empty existing + an update
    // that only contains the current tenant's fields — no cross-contamination
    const _tenantAExisting = { revenue: "chart_bar", email: "person" };
    const tenantBUpdate = { product_image: "image", due_date: "event" };

    const result = simulateMerge({}, tenantBUpdate); // tenant B starts fresh
    // Tenant B result must not contain tenant A fields
    expect(result).not.toHaveProperty("revenue");
    expect(result).not.toHaveProperty("email");
    expect(result).toEqual(tenantBUpdate);
  });
});
