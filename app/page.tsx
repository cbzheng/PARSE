import { ExampleRunPage, LiveRunPage } from "@/src/storyline-renderer/StorylinePage";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * `npm run parse:run` and `npm run parse:view` print a link that carries
 * `source`, `events` and `runId`; that link opens the run they serve. With no
 * such query the page opens the bundled example recording instead.
 */
export default async function Home({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  return params.source !== undefined || params.events !== undefined
    ? <LiveRunPage />
    : <ExampleRunPage />;
}
