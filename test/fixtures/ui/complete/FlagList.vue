<script setup lang="ts">
import { createClient } from "../../../../src/client.ts";
import type { registry } from "../../../example/registry.ts";

const client = createClient<typeof registry>({ baseUrl: "/operations", caller: "ui" });
const found = await client.flags.find({ environment: "production" });
</script>

<template>
  <ul>
    <li v-for="flag in found.ok ? found.output.flags : []" :key="flag.flag">{{ flag.flag }}</li>
  </ul>
</template>
