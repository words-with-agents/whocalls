<script lang="ts">
  import { client } from "./client.ts";
  const post = (text: string) => client.call("notices.post", { text });
</script>

<button onclick={() => post("hello")}>Post</button>
