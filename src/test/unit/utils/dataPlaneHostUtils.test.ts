// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.
import * as assert from "assert";
import { DataPlaneHostUtils } from "../../../utils/dataPlaneHostUtils";

describe("DataPlaneHostUtils", () => {
    it("normalizes valid API Center data plane URLs", () => {
        const expected = "contoso.data.eastus.azure-apicenter.ms";
        for (const input of [
            "contoso.data.eastus.azure-apicenter.ms",
            "https://contoso.data.eastus.azure-apicenter.ms",
            "  HTTPS://Contoso.data.eastus.azure-apicenter.ms/  ",
            "https://contoso.data.eastus.azure-apicenter.ms/workspaces/default",
        ]) {
            assert.equal(DataPlaneHostUtils.normalizeDataPlaneHost(input), expected, input);
        }
    });

    it("rejects URLs outside the API Center data plane domain", () => {
        for (const input of [
            undefined,
            "",
            "fakeRuntimeUrl",
            "https://attacker.example.com",
            "https://contoso.data.eastus.azure-apicenter.ms.attacker.com",
            "https://azure-apicenter.ms",
            "https://.azure-apicenter.ms",
            "https://contosoazure-apicenter.ms",
            "http://contoso.data.eastus.azure-apicenter.ms",
            "javascript:alert(1)",
            "//attacker.example.com",
            "https://user@contoso.data.eastus.azure-apicenter.ms",
            "https://attacker.example.com@contoso.data.eastus.azure-apicenter.ms",
            "https://contoso.data.eastus.azure-apicenter.ms:8443",
            "https://contoso.data.eastus.azure-apicenter.ms/other",
            "https://contoso.data.eastus.azure-apicenter.ms?x=1",
            "https://contoso.data.eastus.azure-apicenter.ms#frag",
            "contoso.data.eastus.azure-apicenter.ms/../../attacker.example.com",
        ]) {
            assert.equal(DataPlaneHostUtils.normalizeDataPlaneHost(input), undefined, String(input));
        }
    });

    it("validates stored domains", () => {
        assert.equal(DataPlaneHostUtils.isValidDataPlaneHost("contoso.data.eastus.azure-apicenter.ms"), true);
        assert.equal(DataPlaneHostUtils.isValidDataPlaneHost("https://contoso.data.eastus.azure-apicenter.ms"), false);
        assert.equal(DataPlaneHostUtils.isValidDataPlaneHost("attacker.example.com"), false);
    });
});