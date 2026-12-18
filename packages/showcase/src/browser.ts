import { z } from "zod";

// Configure Zod before importing schemas. The browser CSP disallows dynamic code.
z.config({ jitless: true });
