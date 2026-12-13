// Package journey stores private reflections outside the blog post indexes.
package journey

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aws/aws-lambda-go/events"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"serverless-blog/go-functions/internal/domain"
	"serverless-blog/go-functions/internal/middleware"
	"serverless-blog/go-functions/internal/poststore"
)

// Resource is handled only by the authenticated article GET and PUT routes.
const Resource = "_journey"

// Keep each page comfortably below the item size limit even for multibyte notes.
const pageSize = 64

type reader interface {
	GetItem(context.Context, *dynamodb.GetItemInput, ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error)
}
type writer interface {
	reader
	TransactWriteItems(context.Context, *dynamodb.TransactWriteItemsInput, ...func(*dynamodb.Options)) (*dynamodb.TransactWriteItemsOutput, error)
}

type answer struct {
	PostID string `json:"postId"`
	Stance string `json:"stance"`
	Note   string `json:"note"`
	Days   int    `json:"days"`
}
type entry struct {
	answer
	Title       string `json:"title"`
	PublishedAt string `json:"publishedAt"`
	RecordedAt  string `json:"recordedAt"`
}
type page struct {
	ID      string  `json:"-" dynamodbav:"id"`
	Version int64   `json:"-" dynamodbav:"version"`
	Entries []entry `json:"entries"`
	Before  int64   `json:"before,omitempty"`
}

func pageID(user string, before int64) string {
	key := poststore.JourneyPrefix + user
	if before != 0 {
		return fmt.Sprintf("%s#page#%d", key, before)
	}
	return key
}

func load(ctx context.Context, db reader, table, user string, before int64) (page, error) {
	id := pageID(user, before)
	p := page{ID: id, Entries: []entry{}}
	result, err := db.GetItem(ctx, &dynamodb.GetItemInput{TableName: &table, ConsistentRead: aws.Bool(true), Key: map[string]types.AttributeValue{"id": &types.AttributeValueMemberS{Value: id}}})
	if err != nil {
		return p, err
	}
	if len(result.Item) == 0 {
		if before != 0 {
			return p, errors.New("missing journal page")
		}
		return p, nil
	}
	if err := attributevalue.UnmarshalMap(result.Item, &p); err != nil {
		return p, err
	}
	if p.ID != id || p.Version <= 0 || p.Version != p.Before+int64(len(p.Entries)) || len(p.Entries) > pageSize {
		return p, errors.New("invalid journal page")
	}
	return p, nil
}

// Read derives every page key from the verified subject, never from a supplied owner.
func Read(ctx context.Context, db reader, table, user, cursor string) (events.APIGatewayProxyResponse, error) {
	var before int64
	if user == "" {
		return middleware.MessageResponse(401, "unauthorized")
	}
	if cursor != "" {
		v, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil || v <= 0 || v%pageSize != 0 {
			return middleware.MessageResponse(400, "invalid cursor")
		}
		before = v
	}
	p, err := load(ctx, db, table, user, before)
	if err != nil {
		return middleware.ServerError(ctx, "failed to read journal", err)
	}
	return middleware.JSONResponse(200, p)
}

func (a answer) valid() bool {
	if a.PostID == "" || len(a.PostID) > 256 || poststore.IsReservedID(a.PostID) || a.Note == "" || utf8.RuneCountInString(a.Note) > 600 {
		return false
	}
	switch a.Stance {
	case "changed", "deeper", "same", "open":
		return true
	}
	return false
}

func milestone(age time.Duration) int {
	for _, days := range []int{365, 90, 30} {
		if age >= time.Duration(days)*24*time.Hour {
			return days
		}
	}
	return 0
}

// Save records the article title and publication date at reflection time.
// Subsequent edits or unpublishing never rewrite the private timeline.
func Save(ctx context.Context, db writer, table, user, body string) (events.APIGatewayProxyResponse, error) {
	if user == "" {
		return middleware.MessageResponse(401, "unauthorized")
	}
	var a answer
	if err := json.Unmarshal([]byte(body), &a); err != nil {
		return middleware.MessageResponse(400, "invalid JSON")
	}
	a.Note = strings.TrimSpace(a.Note)
	if !a.valid() {
		return middleware.MessageResponse(400, "invalid reflection")
	}
	result, err := db.GetItem(ctx, &dynamodb.GetItemInput{
		TableName: &table, ConsistentRead: aws.Bool(true),
		Key:                  map[string]types.AttributeValue{"id": &types.AttributeValueMemberS{Value: a.PostID}},
		ProjectionExpression: aws.String("authorId, publishStatus, publishedAt, title"),
	})
	if err != nil {
		return middleware.ServerError(ctx, "failed to read article", err)
	}
	if len(result.Item) == 0 {
		return middleware.MessageResponse(404, "article not found")
	}
	var post domain.BlogPost
	if err = attributevalue.UnmarshalMap(result.Item, &post); err != nil {
		return middleware.ServerError(ctx, "invalid article", err)
	}
	if post.AuthorID != user {
		return middleware.MessageResponse(403, "forbidden")
	}
	date := aws.ToString(post.PublishedAt)
	published, err := time.Parse(time.RFC3339, date)
	now := time.Now().UTC()
	if err != nil || post.PublishStatus != domain.PublishStatusPublished || a.Days <= 0 || milestone(now.Sub(published)) != a.Days {
		return middleware.MessageResponse(400, "quest unavailable")
	}
	title := []rune(post.Title)
	e := entry{answer: a, Title: string(title[:min(len(title), 300)]), PublishedAt: date, RecordedAt: now.Format(time.RFC3339Nano)}
	return persist(ctx, db, table, user, e)
}

func persist(ctx context.Context, db writer, table, user string, e entry) (events.APIGatewayProxyResponse, error) {
	p, err := load(ctx, db, table, user, 0)
	if err != nil {
		return middleware.ServerError(ctx, "failed to read journal", err)
	}
	writes, err := appendEntry(table, user, p, e)
	if err != nil {
		return middleware.ServerError(ctx, "failed to prepare journal", err)
	}
	_, err = db.TransactWriteItems(ctx, &dynamodb.TransactWriteItemsInput{TransactItems: writes})
	if poststore.IsConflict(err) {
		return middleware.MessageResponse(409, "journal changed or quest completed")
	}
	if err != nil {
		return middleware.ServerError(ctx, "failed to save reflection", err)
	}
	return middleware.JSONResponse(200, e)
}

// Only the head changes. Rotate full pages atomically and reserve one reward
// per owner, article and milestone, including retries after a lost response.
func appendEntry(table, user string, p page, e entry) ([]types.TransactWriteItem, error) {
	once := aws.String("attribute_not_exists(id)")
	key := fmt.Sprintf("%s#quest#%d#%s", p.ID, e.Days, e.PostID)
	writes := []types.TransactWriteItem{{Put: &types.Put{TableName: &table, Item: map[string]types.AttributeValue{"id": &types.AttributeValueMemberS{Value: key}}, ConditionExpression: once}}}
	if len(p.Entries) == pageSize {
		archived := p
		archived.ID = pageID(user, p.Version)
		item, err := attributevalue.MarshalMap(archived)
		if err != nil {
			return nil, err
		}
		writes = append(writes, types.TransactWriteItem{Put: &types.Put{TableName: &table, Item: item, ConditionExpression: once}})
		p.Before = p.Version
		p.Entries = nil
	}
	head := &types.Put{TableName: &table, ConditionExpression: once}
	if p.Version > 0 {
		head.ConditionExpression, head.ExpressionAttributeNames, head.ExpressionAttributeValues = poststore.VersionCondition(p.Version)
	}
	p.Version++
	p.Entries = append(p.Entries, e)
	item, err := attributevalue.MarshalMap(p)
	if err != nil {
		return nil, err
	}
	head.Item = item
	return append(writes, types.TransactWriteItem{Put: head}), nil
}
