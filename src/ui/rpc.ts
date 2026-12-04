import { experimental_useRpcQuery, type StandardSchemaV1InferInput } from "@get-bb/plugin-sdk/app";
import { primeAppContract } from "../panel-contract.js";

type Method = keyof typeof primeAppContract;

/** One of the plugin's app RPC reads through bb's shared query cache; the server refreshes it by tag when the data changes. */
export function useRead<M extends Method>(
  method: M,
  input: StandardSchemaV1InferInput<(typeof primeAppContract)[M]["input"]>,
  options: { enabled?: boolean } = {},
) {
  const query = experimental_useRpcQuery({ contract: primeAppContract, method, input, enabled: options.enabled });
  return {
    data: query.data,
    error: query.error?.message ?? null,
    loading: query.isFetching,
    reload: () => void query.refetch(),
  };
}
