import { z } from "zod";

// A git branch name that can never be read as an option: it is passed to git as an argument.
export const BranchName = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/)
  .refine((name) => !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock"), {
    message: "not a valid branch name",
  });
