import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import "hardhat-tracer";

import { config as dotEnvConfig } from "dotenv";
dotEnvConfig();

const config: HardhatUserConfig = {
  networks: {
    hardhat: {},
    ...(process.env.KEY_MONAD && {
      monad: {
        url: process.env.MONAD_RPC_URL || "https://rpc.monad.xyz",
        chainId: 143,
        accounts: [process.env.KEY_MONAD],
      },
    }),
  },
  solidity: { compilers: [{ version: "0.8.27", settings: { optimizer: { enabled: true, runs: 200 } } }] },
  etherscan: {
    apiKey: {
      monad: process.env.MONAD_SCAN_KEY || "",
    },
    customChains: [
      {
        network: "monad",
        chainId: 143,
        urls: {
          apiURL: "https://api.etherscan.io/v2/api?chainid=143",
          browserURL: "https://monadscan.com",
        },
      },
    ],
  },
};

export default { ...config, sourcify: { enabled: false } };
