package protocol

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

const Version = 1
const BatchSize = 100
const PageSize = 500
const MaxRecords = 200000

type Operation struct {
	Protocol int                        `json:"protocol"`
	ID       string                     `json:"id"`
	LedgerID string                     `json:"ledgerId"`
	DeviceID string                     `json:"deviceId"`
	RecordID string                     `json:"recordId"`
	Clock    string                     `json:"clock"`
	Kind     string                     `json:"kind"`
	Fields   map[string]json.RawMessage `json:"fields"`
	Restores []string                   `json:"restores"`
}
type Request struct {
	Protocol   int         `json:"protocol"`
	LedgerID   string      `json:"ledgerId"`
	Cursor     string      `json:"cursor"`
	Operations []Operation `json:"operations"`
	Through    string      `json:"through,omitempty"`
}
type Response struct {
	Protocol     int         `json:"protocol"`
	Cursor       string      `json:"cursor"`
	Acknowledged []string    `json:"acknowledged"`
	Changes      []Operation `json:"changes"`
	HasMore      bool        `json:"hasMore"`
	Through      string      `json:"through,omitempty"`
}

var idPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$`)
var clockPattern = regexp.MustCompile(`^(\d{15}):(\d{6}):([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$`)
var cursorPattern = regexp.MustCompile(`^\d{1,19}$`)
var categories = map[string]string{
	"Housing": "expense", "Food & drink": "expense", "Shopping": "expense", "Transport": "expense",
	"Bills": "expense", "Entertainment": "expense", "Health": "expense", "Other": "expense",
	"Salary": "income", "Freelance": "income", "Other income": "income",
}

func (r Request) Validate(now time.Time) error {
	if r.Protocol != Version {
		return errors.New("unsupported sync protocol; update Pocket Ledger")
	}
	if r.LedgerID != "main" {
		return errors.New("invalid ledger")
	}
	if !cursorPattern.MatchString(r.Cursor) {
		return errors.New("invalid cursor")
	}
	if _, err := strconv.ParseInt(r.Cursor, 10, 64); err != nil {
		return errors.New("invalid cursor")
	}
	if r.Through != "" {
		through, err := strconv.ParseInt(r.Through, 10, 64)
		cursor, _ := strconv.ParseInt(r.Cursor, 10, 64)
		if err != nil || !cursorPattern.MatchString(r.Through) || through < cursor {
			return errors.New("invalid checkpoint cursor")
		}
	}
	if r.Operations == nil || len(r.Operations) > BatchSize {
		return errors.New("operations must be an array of at most 100 changes")
	}
	for _, op := range r.Operations {
		if err := op.Validate(now); err != nil {
			return err
		}
	}
	return nil
}
func (op Operation) Validate(now time.Time) error {
	if op.Protocol != Version || op.LedgerID != "main" {
		return errors.New("unsupported protocol or ledger")
	}
	if !idPattern.MatchString(op.ID) || !idPattern.MatchString(op.RecordID) || !idPattern.MatchString(op.DeviceID) {
		return errors.New("invalid operation identity")
	}
	match := clockPattern.FindStringSubmatch(op.Clock)
	if match == nil || match[3] != op.DeviceID {
		return errors.New("invalid clock")
	}
	millis, _ := strconv.ParseInt(match[1], 10, 64)
	if millis > now.Add(5*time.Minute).UnixMilli() {
		return errors.New("device clock is too far in the future")
	}
	if op.Kind != "put" && op.Kind != "delete" && op.Kind != "restore" {
		return errors.New("invalid operation kind")
	}
	if op.Fields == nil || (op.Kind == "put" && len(op.Fields) == 0) || (op.Kind == "delete" && len(op.Fields) != 0) {
		return errors.New("invalid changed fields")
	}
	if op.Restores == nil || len(op.Restores) > 10000 || (op.Kind != "restore" && len(op.Restores) > 0) {
		return errors.New("invalid deletion references")
	}
	for _, id := range op.Restores {
		if !idPattern.MatchString(id) {
			return errors.New("invalid deletion reference")
		}
	}
	for key, raw := range op.Fields {
		switch key {
		case "amountCents":
			var amount float64
			if json.Unmarshal(raw, &amount) != nil || math.Trunc(amount) != amount || amount <= 0 || amount > 999999999 {
				return errors.New("invalid integer amount")
			}
		case "description":
			var value string
			if json.Unmarshal(raw, &value) != nil || strings.TrimSpace(value) == "" || len(utf16.Encode([]rune(value))) > 80 {
				return errors.New("invalid description")
			}
		case "date":
			var value string
			if json.Unmarshal(raw, &value) != nil {
				return errors.New("invalid date")
			}
			date, err := time.Parse("2006-01-02", value)
			if err != nil || date.Year() == 0 || date.Format("2006-01-02") != value {
				return errors.New("invalid date")
			}
		case "classification":
			var value map[string]string
			if json.Unmarshal(raw, &value) != nil || len(value) != 2 || categories[value["category"]] == "" || categories[value["category"]] != value["type"] {
				return errors.New("category must match transaction type")
			}
		default:
			return fmt.Errorf("unknown field %q", key)
		}
	}
	return nil
}
