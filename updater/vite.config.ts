// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 AMOK / Europe Magic Wand
import { defineConfig } from 'vite';

// Relative base so the site works at a custom domain root and under a
// project-pages sub-path alike.
export default defineConfig({
  base: './',
  build: { target: 'es2022', sourcemap: true },
});
