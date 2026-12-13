// Package main provides the GetPost Lambda function for retrieving posts (authenticated).
//
// Requirement 3.2: 記事取得 (GET /posts/:id - 認証必須)
//   - 認証付きの有効な記事取得リクエストと有効な記事IDを受信したとき、GetPost LambdaはDynamoDBから記事を返す
//   - 記事IDがDynamoDBに存在しない場合、GetPost LambdaはHTTP 404を返す
//   - リクエストに有効な認証がない場合、GetPost LambdaはHTTP 401を返す
package main

import (
	"context"
	"errors"
	"os"

	"github.com/aws/aws-lambda-go/events"
	"github.com/aws/aws-lambda-go/lambda"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/feature/dynamodb/attributevalue"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"

	"serverless-blog/go-functions/internal/auth"
	"serverless-blog/go-functions/internal/clients"
	"serverless-blog/go-functions/internal/domain"
	"serverless-blog/go-functions/internal/journey"
	"serverless-blog/go-functions/internal/middleware"
	"serverless-blog/go-functions/internal/poststore"
)

// DynamoDBClientInterface defines the interface for DynamoDB operations (for testing)
type DynamoDBClientInterface interface {
	GetItem(ctx context.Context, params *dynamodb.GetItemInput, optFns ...func(*dynamodb.Options)) (*dynamodb.GetItemOutput, error)
}

// dynamoClientGetter is a function that returns the DynamoDB client
// This can be overridden in tests
var dynamoClientGetter = func() (DynamoDBClientInterface, error) {
	return clients.GetDynamoDB()
}

// Handler handles GET /posts/:id requests (authenticated)
func Handler(ctx context.Context, request events.APIGatewayProxyRequest) (events.APIGatewayProxyResponse, error) {
	return middleware.HandleRequest(ctx, request, handleRequest)
}

func handleRequest(ctx context.Context, request events.APIGatewayProxyRequest) (events.APIGatewayProxyResponse, error) {
	// Validate authentication first
	userID := auth.UserID(request)
	if userID == "" {
		return middleware.MessageResponse(401, "unauthorized")
	}

	// Validate post ID from path parameters
	postID := request.PathParameters["id"]
	if postID == "" {
		return middleware.MessageResponse(400, "post ID is required")
	}
	if poststore.IsReservedID(postID) {
		return middleware.MessageResponse(404, "post not found")
	}

	// Check for TABLE_NAME
	tableName := os.Getenv("TABLE_NAME")
	if tableName == "" {
		return middleware.ServerError(ctx, "server configuration error", errors.New("TABLE_NAME is not configured"))
	}

	// Get DynamoDB client
	dynamoClient, err := dynamoClientGetter()
	if err != nil {
		return middleware.ServerError(ctx, "server error", err)
	}

	// Get the post from DynamoDB
	if postID == journey.Resource {
		return journey.Read(ctx, dynamoClient, tableName, userID, request.QueryStringParameters["before"])
	}
	getInput := &dynamodb.GetItemInput{
		TableName:      &tableName,
		ConsistentRead: aws.Bool(true),
		Key: map[string]types.AttributeValue{
			"id": &types.AttributeValueMemberS{Value: postID},
		},
	}

	result, err := dynamoClient.GetItem(ctx, getInput)
	if err != nil {
		return middleware.ServerError(ctx, "failed to retrieve post", err)
	}

	// Check if item was found
	if len(result.Item) == 0 {
		return middleware.MessageResponse(404, "post not found")
	}

	// Unmarshal the post
	var post domain.BlogPost
	if err := attributevalue.UnmarshalMap(result.Item, &post); err != nil {
		return middleware.ServerError(ctx, "failed to parse post data", err)
	}

	// Security: Non-published posts (fail-closed) can only be accessed by their author.
	// Published posts can be accessed by any authenticated user.
	if post.PublishStatus != domain.PublishStatusPublished && post.AuthorID != userID {
		return middleware.MessageResponse(403, "forbidden: you can only access your own draft posts")
	}

	return middleware.JSONResponse(200, post)
}

func main() {
	lambda.Start(Handler)
}
