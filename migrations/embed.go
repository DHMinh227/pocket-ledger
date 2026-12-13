package migrations

import _ "embed"

//go:embed 001.sql
var Schema string

//go:embed 002.sql
var SchemaV2 string
