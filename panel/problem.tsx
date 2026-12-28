import { Callout, Text } from "@conduit/plugin";

/** An error of a database can have several lines: what is wrong, details, a hint. */
export const Problem = ({ text }: { text: string }) => (
  <Callout tone="danger">
    {text.split("\n").map((line, index) => (
      <Text key={index}>{line}</Text>
    ))}
  </Callout>
);
