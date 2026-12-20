import { z } from "zod";

/**
 * The short form a GC fills in when it opens a project. Every field beyond the name is optional:
 * the documents carry the rest, and a field the GC leaves blank stays blank rather than being
 * filled from an interpretation.
 */
export const projectTypes = ["office", "residential", "retail", "industrial", "healthcare", "education", "mixed_use", "other"] as const;
export const projectPhases = ["concept", "schematic", "design_development", "construction_documents"] as const;

export const projectTypeLabels: Record<(typeof projectTypes)[number], string> = {
  office: "Office", residential: "Residential", retail: "Retail", industrial: "Industrial",
  healthcare: "Healthcare", education: "Education", mixed_use: "Mixed use", other: "Other",
};

export const projectPhaseLabels: Record<(typeof projectPhases)[number], string> = {
  concept: "Concept", schematic: "Schematic design", design_development: "Design development",
  construction_documents: "Construction documents",
};

export const projectProfileSchema = z.strictObject({
  name: z.string().trim().min(1, "Enter a project name").max(200, "Keep the name under 200 characters"),
  jobReference: z.string().trim().max(100, "Keep the job reference under 100 characters").optional(),
  location: z.string().trim().min(1, "Enter the location or leave it blank").max(200, "Keep the location under 200 characters").optional(),
  owner: z.string().trim().min(1, "Enter the owner or leave it blank").max(200, "Keep the owner under 200 characters").optional(),
  architect: z.string().trim().min(1, "Enter the architect or leave it blank").max(200, "Keep the architect under 200 characters").optional(),
  projectType: z.enum(projectTypes).optional(),
  phase: z.enum(projectPhases).optional(),
});

export type ProjectProfile = z.infer<typeof projectProfileSchema>;

export const maxProjectDocuments = 8;
