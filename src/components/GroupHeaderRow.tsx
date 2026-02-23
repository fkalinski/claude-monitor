import { Box, Text } from "ink";
import type { TreeItem } from "../types.js";
import { formatTokens } from "../store.js";
import { formatCost } from "../pricing.js";
import { TextSpinner } from "./TextSpinner.js";

interface GroupHeaderRowProps {
  item: Extract<TreeItem, { kind: "group" }>;
  selected: boolean;
  width: number;
}

export function GroupHeaderRow({ item, selected, width }: GroupHeaderRowProps) {
  const tokensStr = formatTokens(item.totalTokens);
  const costStr = formatCost(item.totalCost);
  const compactCount = `${item.agents.length}ag`;
  const summary = `${compactCount} ${tokensStr} ${costStr}`;

  const prefixWidth = 3; // " ▼ " or spinner
  const availableForSlug = Math.max(20, width - prefixWidth - summary.length - 2);
  const slug = item.slug.length > availableForSlug
    ? item.slug.slice(0, availableForSlug - 3) + "..."
    : item.slug;

  const collapseIcon = item.collapsed ? "▶" : "▼";
  const parentIcon = item.parentAgent ? "◆ " : "";

  return (
    <Box>
      {item.hasRunning && !item.collapsed ? (
        <Text color="cyan"> <TextSpinner /> </Text>
      ) : (
        <Text dimColor> {collapseIcon} </Text>
      )}
      <Text
        inverse={selected}
        backgroundColor={selected ? "gray" : undefined}
      >
        <Text bold color={selected ? "white" : "magenta"}>{parentIcon}{slug}</Text>
        <Text> </Text>
        <Text dimColor={!selected}>{compactCount}</Text>
        <Text> </Text>
        <Text color="yellow">{tokensStr}</Text>
        <Text> </Text>
        <Text color="yellow">{costStr}</Text>
      </Text>
    </Box>
  );
}
