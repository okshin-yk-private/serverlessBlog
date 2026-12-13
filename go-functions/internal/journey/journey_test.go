package journey

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

type inMemory map[string]map[string]types.AttributeValue

func (db inMemory) GetItem(_ context.Context, in *dynamodb.GetItemInput, _ ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error) {
	return &dynamodb.GetItemOutput{Item: db[in.Key["id"].(*types.AttributeValueMemberS).Value]}, nil
}
func TestArchiveRoundTrip(t *testing.T) {
	db := inMemory{}
	e := entry{answer: answer{PostID: "example", Note: "自分だけの記録", Stance: "open", Days: 90}, Title: "題名"}
	for i := 0; i <= pageSize; i++ {
		p, err := load(t.Context(), db, "test", "me", 0)
		if err != nil {
			t.Fatal(err)
		}
		writes, err := appendEntry("test", "me", p, e)
		if err != nil {
			t.Fatal(err)
		}
		for _, w := range writes {
			item := w.Put.Item
			db[item["id"].(*types.AttributeValueMemberS).Value] = item
		}
	}
	head, err := load(t.Context(), db, "test", "me", 0)
	if err != nil || head.Before != pageSize || len(head.Entries) != 1 || head.Entries[0] != e {
		t.Fatal(head, err)
	}
	for _, tc := range []struct {
		user, cursor string
		code, count  int
	}{
		{"me", "64", 200, pageSize}, {"me", "", 200, 1}, {"other", "", 200, 0}, {"me", "-1", 400, 0}, {"", "", 401, 0},
	} {
		resp, err := Read(t.Context(), db, "test", tc.user, tc.cursor)
		if err != nil || resp.StatusCode != tc.code || strings.Count(resp.Body, e.Note) != tc.count {
			t.Fatal(resp, err)
		}
	}
}
func TestMilestones(t *testing.T) {
	for d, want := range map[int]int{-1: 0, 29: 0, 30: 30, 89: 30, 90: 90, 364: 90, 365: 365, 500: 365} {
		if milestone(time.Duration(d)*24*time.Hour) != want {
			t.Fatal(d)
		}
	}
}

func (db inMemory) TransactWriteItems(_ context.Context, in *dynamodb.TransactWriteItemsInput, _ ...func(*dynamodb.Options)) (*dynamodb.TransactWriteItemsOutput, error) {
	for _, op := range in.TransactItems {
		id := op.Put.Item["id"].(*types.AttributeValueMemberS).Value
		if db[id] != nil && *op.Put.ConditionExpression == "attribute_not_exists(id)" {
			return nil, &types.ConditionalCheckFailedException{}
		}
	}
	for _, op := range in.TransactItems {
		db[op.Put.Item["id"].(*types.AttributeValueMemberS).Value] = op.Put.Item
	}
	return &dynamodb.TransactWriteItemsOutput{}, nil
}

func TestPrivateJournalLifecycle(t *testing.T) {
	db := inMemory{}
	post := map[string]types.AttributeValue{
		"authorId":      &types.AttributeValueMemberS{Value: "me"},
		"title":         &types.AttributeValueMemberS{Value: "original"},
		"publishStatus": &types.AttributeValueMemberS{Value: "published"},
		"publishedAt":   &types.AttributeValueMemberS{Value: time.Now().Add(-91 * 24 * time.Hour).Format(time.RFC3339)},
	}
	const valid = `{"postId":"article","days":90,"note":"private words","stance":"deeper"}`
	check := func(user, body string, want int) {
		t.Helper()
		resp, err := Save(t.Context(), db, "blog", user, body)
		if err != nil || resp.StatusCode != want {
			t.Fatalf("want %d, got %v %v", want, resp, err)
		}
	}
	check("", valid, 401)
	check("me", "{", 400)
	check("me", valid, 404)
	db["article"] = post
	check("someone", valid, 403)
	for _, bad := range []string{
		strings.Replace(valid, "deeper", "bad", 1),
		strings.Replace(valid, "private words", strings.Repeat("字", 601), 1),
		strings.Replace(valid, "90", "30", 1),
		strings.Replace(valid, "article", "JOURNEY#me", 1),
	} {
		check("me", bad, 400)
	}
	check("me", valid, 200)
	check("me", valid, 409)
	post["publishedAt"] = &types.AttributeValueMemberS{Value: time.Now().Add(-366 * 24 * time.Hour).Format(time.RFC3339)}
	check("me", strings.Replace(valid, "90", "365", 1), 200)
	delete(db, "article")
	for _, owner := range []string{"me", "someone"} {
		resp, err := Read(t.Context(), db, "blog", owner, "")
		expected := 0
		if owner == "me" {
			expected = 2
		}
		if err != nil || resp.StatusCode != 200 || strings.Count(resp.Body, "private words") != expected || strings.Count(resp.Body, "original") != expected || strings.Contains(resp.Body, "JOURNEY#") {
			t.Fatal(resp, err)
		}
	}
}

func TestCorruptJournalIsNeverOverwritten(t *testing.T) {
	db := inMemory{"JOURNEY#me": {"version": &types.AttributeValueMemberN{Value: "20"}}}
	resp, err := persist(t.Context(), db, "blog", "me", entry{})
	if err != nil || resp.StatusCode != 500 || len(db) != 1 {
		t.Fatal(resp, err)
	}
	resp, err = Read(t.Context(), db, "blog", "me", "")
	if err != nil || resp.StatusCode != 500 {
		t.Fatal(resp, err)
	}
}
